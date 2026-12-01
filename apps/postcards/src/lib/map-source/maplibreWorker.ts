import { setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";

// MapLibre 6 finds its worker beside its own module, which a bundled chunk is
// not: point it at the worker Vite emits, same-origin, so the CSP's
// `worker-src 'self'` covers it. Imported for this side effect by every file
// that creates a map, before the first `new Map`.
setWorkerUrl(workerUrl);
