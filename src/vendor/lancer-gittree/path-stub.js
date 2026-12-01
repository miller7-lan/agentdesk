// The one helper the GitTree uses from @lancer/shared/path, copied from Lancer's packages/shared/src/path.ts (MIT).
export function fileBasename(path) {
  const trimmed = path.replace(/[/\\]+$/, "");
  if (trimmed.length === 0) return path;
  const separatorIndex = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return separatorIndex >= 0 ? trimmed.slice(separatorIndex + 1) : trimmed;
}
