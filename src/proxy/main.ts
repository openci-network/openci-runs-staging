import { loadProxyOptions } from "./config.ts";
import { startProxy, type ProxyHandle, type ProxyOptions } from "./proxy.ts";

function failStartup(error: unknown): never {
  console.error(`openci-proxy: ${(error as Error).message}`);
  process.exit(1);
}

let options: ProxyOptions;
let proxy: ProxyHandle;
try {
  options = loadProxyOptions(process.env);
  proxy = startProxy(options);
} catch (error) {
  failStartup(error);
}

console.error(`openci-proxy: listening on ${options.hostname}:${proxy.port}`);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    proxy.stop();
    process.exit(0);
  });
}
