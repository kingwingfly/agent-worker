//! Container calls workers-rs 0.8 does not cover.
//!
//! Its `ContainerStartupOptions` hands the runtime a JS `Map` where a plain object of
//! environment variables is expected, and it has no bindings for named image references,
//! instance sizing or the inactivity timeout, so they go through `wasm_bindgen` here.

use wasm_bindgen::{JsCast, prelude::*};
use worker::{
    Container, Result,
    js_sys::{Object, Promise, Reflect},
    wasm_bindgen_futures::JsFuture,
};

use crate::platform::error;

/// The named image key configured under `containers[].images.<name>` in `cloudflare.config.ts`.
pub const BASE_IMAGE: &str = "base";

#[wasm_bindgen]
extern "C" {
    type RawContainer;

    #[wasm_bindgen(method, catch, js_name = start)]
    fn start_with(this: &RawContainer, options: &JsValue) -> std::result::Result<(), JsValue>;

    #[wasm_bindgen(method, catch, js_name = setInactivityTimeout)]
    fn set_inactivity_timeout(
        this: &RawContainer,
        millis: f64,
    ) -> std::result::Result<Promise, JsValue>;
}

fn raw(container: &Container) -> &RawContainer {
    container.as_ref().unchecked_ref()
}

fn named_image(container: &Container, name: &str) -> Result<JsValue> {
    let images = Reflect::get(container.as_ref(), &JsValue::from_str("images"))?;
    if images.is_null() || images.is_undefined() || !images.is_object() {
        return Err(error(format!(
            "container image {name:?} is unavailable: runtime exposed no images map"
        )));
    }
    let reference = Reflect::get(&images, &JsValue::from_str(name))?;
    let Some(text) = reference.as_string() else {
        return Err(error(format!(
            "container image {name:?} is not configured on this Durable Object"
        )));
    };
    if text.is_empty() {
        return Err(error(format!(
            "container image {name:?} resolved to an empty reference"
        )));
    }
    Ok(reference)
}

/// Starts the container from its configured named image with the given instance tier,
/// environment and outbound internet access. Returns as soon as the start is accepted;
/// the ports open later.
pub fn start(
    container: &Container,
    image_name: &str,
    instance: &str,
    env: &[(&str, &str)],
) -> Result<()> {
    let image = named_image(container, image_name)?;
    let vars = Object::new();
    for (name, value) in env {
        Reflect::set(&vars, &JsValue::from_str(name), &JsValue::from_str(value))?;
    }
    let options = Object::new();
    Reflect::set(&options, &JsValue::from_str("image"), &image)?;
    Reflect::set(
        &options,
        &JsValue::from_str("instance"),
        &JsValue::from_str(instance),
    )?;
    Reflect::set(&options, &JsValue::from_str("env"), &vars)?;
    Reflect::set(
        &options,
        &JsValue::from_str("enableInternet"),
        &JsValue::TRUE,
    )?;
    raw(container).start_with(&options)?;
    Ok(())
}

/// Lets the container outlive its Durable Object's last activity by this long, as a
/// backstop for the alarm that normally stops it.
pub async fn keep_alive_for(container: &Container, millis: u64) -> Result<()> {
    let promise = raw(container).set_inactivity_timeout(millis as f64)?;
    JsFuture::from(promise).await?;
    Ok(())
}
