import { ObxError } from "../runtime/deadline";

export function resolveBinary(
  env: Record<string, string | undefined> = Bun.env,
) {
  const dir = env.OBX_BIN_DIR || `${import.meta.dir}/../../../.bin`;
  const path = env.OBSCURA_BIN || `${dir}/obscura`;
  const executable = Bun.which(path);
  if (!executable)
    throw new ObxError(
      "BINARY_MISSING",
      `Obscura executable missing at ${path}. Run bun run setup.`,
    );
  return executable;
}
