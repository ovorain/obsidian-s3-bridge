export const CONFIG_ROOT = '@config';
export const CONFIG_PREFIX = `${CONFIG_ROOT}/`;

const unsafeSegment = /[\p{Cc}\p{Cs}<>:"/\\|?*]/u;
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i;

// Windows can resolve a generated 8.3 name to a different long filename.
// Reserve this shape on every device, even when it is a literal name on disk.
const windowsShortName = /^(?=[^.]{2,8}(?:\.|$))[^. ]*~[0-9]+(?:\.[^. ]{1,3})?$/u;

export function validatePathSegment(segment: string): string {
  if (typeof segment !== 'string' || !segment || unsafeSegment.test(segment) || /[. ]$/.test(segment)) {
    throw new Error('Invalid path segment: use a portable filename without traversal, control characters, or a trailing dot or space');
  }
  if (windowsDevice.test(segment.split('.', 1)[0].trimEnd())) {
    throw new Error('Invalid path segment: Windows reserves this device name');
  }
  if (windowsShortName.test(segment)) {
    throw new Error('Invalid path segment: rename this file or folder to avoid a Windows short name alias');
  }
  return segment;
}

function pathSegments(path: string): string[] {
  if (typeof path !== 'string') throw new Error('Invalid path: expected a string');
  const segments = path.split('/');
  for (const segment of segments) validatePathSegment(segment);
  return segments;
}

export function validateLogicalPath(path: string): string {
  const parts = pathSegments(path);
  if (parts[0].toLowerCase() === CONFIG_ROOT && (parts[0] !== CONFIG_ROOT || parts.length === 1)) {
    throw new Error('Invalid logical path: the reserved @config namespace must use @config/ followed by a path');
  }
  return path;
}

export function validateVaultPath(path: string): string {
  const parts = pathSegments(path);
  if (parts[0].toLowerCase() === CONFIG_ROOT) {
    throw new Error('Invalid vault path: the top-level @config namespace is reserved for Obsidian configuration');
  }
  return path;
}

export function validatePluginId(id: string): string {
  try {
    return validatePathSegment(id);
  } catch {
    throw new Error('Invalid plugin ID: expected one portable folder name');
  }
}
