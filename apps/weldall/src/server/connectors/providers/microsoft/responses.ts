// Whoever holds one of these reads the file without a sign-in, so past Weldall and its audit log.
const downloadKeys = ["@microsoft.graph.downloadUrl", "@content.downloadUrl"];

/**
 * Removes the pre-authenticated download addresses of files from a Graph answer. A downloaded
 * JSON file that contains such a field, such as a saved Graph answer, is rewritten too.
 */
export function removeDownloadAddresses({
  headers,
  body,
}: {
  headers: Headers;
  body: Uint8Array;
}): Uint8Array {
  if (!headers.get("content-type")?.toLowerCase().includes("json")) return body;
  const text = new TextDecoder().decode(body);
  if (!downloadKeys.some((key) => text.includes(`"${key}"`))) return body;
  try {
    const answer: unknown = JSON.parse(text, (key, value: unknown) =>
      downloadKeys.includes(key) ? undefined : value,
    );
    return Buffer.from(JSON.stringify(answer));
  } catch {
    // Graph's own answers parse; anything else is passed on as it came.
    return body;
  }
}
