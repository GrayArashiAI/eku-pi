/** QQ names a picture by the MD5 of its bytes, which is its content id, or by that as a GUID. */
export function contentIdOf(fileName: string): string | null {
  const [, md5] = /^([0-9a-f]{32})(?:\.\w+)?$/i.exec(fileName.replace(/[{}-]/g, '')) ?? [];
  return md5?.toLowerCase() ?? null;
}
