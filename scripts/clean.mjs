// Remove a build directory of the package npm is running in.
import { rmSync } from "node:fs";

rmSync(process.argv[2], { recursive: true, force: true });
