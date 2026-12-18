//! The one Durable Object in front of the shared MCP container. It starts the container
//! on the first request, forwards requests to it and stops it once nobody has used it for
//! a while.

use std::{
    cell::{Cell, RefCell},
    rc::Rc,
    time::Duration,
};

use agent_proto::MCP_PORT;
use futures_util::{
    FutureExt,
    future::{LocalBoxFuture, Shared},
};
use worker::{
    DurableObject, Env, Fetcher, Request, Response, Result, State, console_error, durable_object,
};

use crate::{config::Config, container_ext, mcp_probe, platform::error};

pub const MCP_BINDING: &str = "MCP_HOST";
/// Every agent talks to the same instance.
pub const MCP_INSTANCE: &str = "shared";
/// Requests to this path start the container and keep it up without being forwarded.
/// Sessions call it when a turn begins, so the cold start overlaps the first model call.
pub const WARM_PATH: &str = "/__warm";

const BUSY_RECHECK_MS: u64 = 60_000;

type Probe = Shared<LocalBoxFuture<'static, std::result::Result<(), String>>>;

#[durable_object]
pub struct McpContainerDO {
    state: Rc<State>,
    env: Env,
    /// Concurrent callers share the cold probe. Its successful result is cached.
    probe: RefCell<Option<Probe>>,
    /// Requests whose response headers have not arrived yet.
    in_flight: Cell<u32>,
}

impl McpContainerDO {
    fn forget(&self, probe: &Probe) {
        if self
            .probe
            .borrow()
            .as_ref()
            .is_some_and(|current| current.ptr_eq(probe))
        {
            self.probe.take();
        }
    }

    async fn ensure_ready(&self, cfg: &Config) -> Result<(Fetcher, Probe)> {
        let container = self
            .state
            .container()
            .ok_or_else(|| error("McpContainerDO has no container"))?;
        if !container.running() {
            self.probe.take();
            // Read at every start, so a secret that was changed is in the next container.
            // A missing one leaves the container stopped: an MCP server without its
            // credentials would only fail later, at the first tool call.
            let vars = cfg.mcp_container_vars(&self.env)?;
            let vars: Vec<(&str, &str)> = vars
                .iter()
                .map(|(name, value)| (name.as_str(), value.as_str()))
                .collect();
            container_ext::start(
                &container,
                container_ext::BASE_IMAGE,
                cfg.mcp_instance_type.as_str(),
                &vars,
            )?;
        }
        let port = container.get_tcp_port(MCP_PORT)?;
        let probe = self
            .probe
            .borrow_mut()
            .get_or_insert_with(|| {
                mcp_probe::wait(port.clone(), self.state.clone())
                    .boxed_local()
                    .shared()
            })
            .clone();
        if let Err(cause) = probe.clone().await {
            self.forget(&probe);
            return Err(error(cause));
        }
        Ok((port, probe))
    }

    async fn serve(&self, request: Request) -> Result<Response> {
        let cfg = Config::load(&self.env)?;
        // A container that fails its cold probe also gets an idle shutdown.
        self.state
            .storage()
            .set_alarm(Duration::from_millis(cfg.mcp_idle_ttl_ms))
            .await?;
        let (port, probe) = match self.ensure_ready(&cfg).await {
            Ok(ready) => ready,
            Err(error) => {
                console_error!("MCP container: {error}");
                return Response::error("the MCP server is unavailable", 503);
            }
        };
        if request.path() == WARM_PATH {
            return Response::empty();
        }

        let response = port.fetch_request(request).await;
        if response
            .as_ref()
            .map_or(true, |r| matches!(r.status_code(), 502..=504))
        {
            self.forget(&probe);
        }
        response
    }
}

impl DurableObject for McpContainerDO {
    fn new(state: State, env: Env) -> Self {
        Self {
            state: Rc::new(state),
            env,
            probe: RefCell::default(),
            in_flight: Cell::new(0),
        }
    }

    async fn fetch(&self, request: Request) -> Result<Response> {
        self.in_flight.set(self.in_flight.get() + 1);
        let response = self.serve(request).await;
        self.in_flight.set(self.in_flight.get() - 1);
        response
    }

    async fn alarm(&self) -> Result<Response> {
        if self.in_flight.get() > 0 {
            self.state
                .storage()
                .set_alarm(Duration::from_millis(BUSY_RECHECK_MS))
                .await?;
        } else if let Some(container) = self.state.container()
            && container.running()
        {
            self.probe.take();
            container.destroy(None).await?;
        }
        Response::empty()
    }
}
