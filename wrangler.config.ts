import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig(({ mode }) => {
  if (mode === "billing") {
    return {
      rules: [
        {
          type: "Text",
          globs: [
            "**/public/assets/*.js",
            "**/public/assets/*.css",
            "**/public/assets/*.txt",
          ],
          fallthrough: true,
        },
        {
          type: "Data",
          globs: ["**/public/assets/*.webp", "**/public/assets/*.woff2"],
          fallthrough: true,
        },
      ],
      types: {
        generate: false,
      },
    };
  }

  return {
    build: {
      command: "sh crates/gateway/build-release.sh",
    },
    types: {
      generate: false,
    },
  };
});
