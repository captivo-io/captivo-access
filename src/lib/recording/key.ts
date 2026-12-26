/**
 * A recording key becomes a directory name on the connector, and erasing the
 * recording removes that directory. So a key never starts with a dot and never
 * climbs: "." would name the directory that holds every recording. The same rule
 * as the connector's own (connector/recstore.go, safeSegment).
 */
export function isRecordingKey(key: string): boolean {
  return /^[A-Za-z0-9_:@-][A-Za-z0-9_.:@-]{0,199}$/.test(key) && !key.includes("..");
}
