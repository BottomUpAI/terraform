// The ids of the live-data sources, for the manifest validator (src/manifest.mjs), which both the
// main Lambda and the data gate run. It is a committed list on purpose: the main bundle must not
// carry the whole catalog just to check `uses`. Adding a source means adding its id here in the
// same reviewed change as data/sources/<id>.json; data/test/c-data-ids.test.mjs fails if this list
// and the catalog on disk ever differ.
export const DATA_IDS = Object.freeze(["quakes", "river-now", "space-kp", "space-wind", "tides-next", "tides-now", "weather-now"]);
