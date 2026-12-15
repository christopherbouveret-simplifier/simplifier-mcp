import path from "node:path";
import { fileURLToPath } from "node:url";

/** Package root (works from src/ via tsx and from dist/). Kept separate so tests can mock it. */
export function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}
