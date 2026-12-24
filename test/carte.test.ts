import { describe, expect, it } from "vitest";
import pkg from "../package.json";

describe("the vector map", () => {
  it("loads the MapLibre copied by scripts/map-assets.mjs (same version)", async () => {
    const script = (await import("../src/app/client.js.txt")).default as string;
    const version = (pkg.dependencies as Record<string, string>)["maplibre-gl"];
    expect(script).toContain(`"/carte/maplibre-${version}/maplibre-gl.mjs"`);
  });
});
