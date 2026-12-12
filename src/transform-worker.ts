/**
 * SinwanJS Compiler — `TransformPool` worker entry: compiles each request it receives.
 */

import { handlePoolRequest, type PoolReady, type PoolRequest } from "./transform-pool";

declare var self: Worker;

self.onmessage = (event: MessageEvent<PoolRequest>) => {
  self.postMessage(handlePoolRequest(event.data));
};

const ready: PoolReady = { ready: true };
self.postMessage(ready);
