import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
export const piRoot = path.join(appData, "npm/node_modules/@earendil-works/pi-coding-agent");
const { createJiti } = await import(pathToFileURL(path.join(piRoot, "node_modules/jiti/lib/jiti.mjs")).href);
const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": path.join(piRoot, "dist/index.js"),
    typebox: path.join(piRoot, "node_modules/typebox/build/index.mjs"),
  },
});

export async function loadExtensionModule(relativePath: string): Promise<any> {
  return jiti.import(pathToFileURL(path.resolve(import.meta.dirname, relativePath)).href);
}
