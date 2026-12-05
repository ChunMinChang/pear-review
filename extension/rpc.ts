import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import * as v from "vscode";
import { Call } from "./model";
export function backend(ctx: v.ExtensionContext): Call {
  const binary = join(ctx.extensionPath, "bin", "pear-review-engine");
  return <T>(method: string, params: object) =>
    new Promise<T>((resolve, reject) => {
      const id = randomUUID();
      const child = spawn(binary, [ctx.globalStorageUri.fsPath], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const output: Buffer[] = [],
        errors: Buffer[] = [];
      child.stdout.on("data", (b) => output.push(b));
      child.stderr.on("data", (b) => errors.push(b));
      child.on("error", reject);
      child.stdin.on("error", reject);
      child.on("close", (code) => {
        try {
          if (code !== 0)
            throw Error(
              Buffer.concat(errors).toString() || "Review engine stopped",
            );
          const response = JSON.parse(Buffer.concat(output).toString());
          if (response.error) throw Error(response.error.message);
          if (response.id !== id) throw Error("Invalid review engine response");
          resolve(response.result);
        } catch (e) {
          reject(e);
        }
      });
      child.stdin.end(
        JSON.stringify({ jsonrpc: "2.0", version: 1, id, method, params }),
      );
    });
}
