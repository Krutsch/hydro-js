import { writeFile } from "node:fs/promises";
import { build } from "esbuild";
import { minify } from "oxc-minify";

// oxc-minify only shortens names and strips whitespace: its names compress
// better than esbuild's, but its own compress step makes rendering slower.
for (const [name, bundle] of [
  ["library.min.js", false],
  ["library.standalone.min.js", true],
] as const) {
  const { outputFiles } = await build({
    entryPoints: ["dist/library.js"],
    bundle,
    format: "esm",
    minifySyntax: true,
    write: false,
  });
  const { code, errors } = await minify(name, outputFiles[0].text, {
    module: true,
    compress: false,
    mangle: { toplevel: true },
  });
  if (errors.length) throw new Error(errors[0].message);
  await writeFile(`dist/${name}`, code);
}
