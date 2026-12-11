export function supportedBunVersion(value: string | undefined): boolean {
  const version = /^1\.(\d+)\.(\d+)$/.exec(value ?? "");
  return version !== null && (Number(version[1]) > 4 || (Number(version[1]) === 4 && Number(version[2]) >= 5));
}
