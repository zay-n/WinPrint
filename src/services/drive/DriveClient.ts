/**
 * DriveClient.ts — Google Drive REST API v3 fetch wrapper
 *
 * Responsibilities:
 *  - All Drive REST calls go through this module
 *  - Obtains an access token via GoogleAuthService on every request
 *  - Automatic 401 recovery: drop the rejected token + one retry
 *  - Classifies failures (DriveErrorKind) so 403 is never confused with 401
 *  - Does NOT know about receipts or printing
 *
 * Drive API docs: https://developers.google.com/drive/api/v3/reference
 *
 * TOKEN LIFECYCLE:
 *  - Access tokens are NEVER passed in as parameters from outside callers.
 *  - On HTTP 401: drop the rejected token, renew silently, retry exactly once.
 *    Concurrent 401s share one renewal.
 *  - Reconnecting can fix it (no usable token, or the token lacks the Drive
 *    scope): DriveAuthError. Anything else: DriveApiError with a kind.
 */

import * as GoogleAuthService from '../auth/GoogleAuthService';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: string;
  parents?: string[];
  trashed?: boolean;
}

export interface DriveFileList {
  files: DriveFile[];
  nextPageToken?: string;
}

const CSV_MIME_TYPES = ['text/csv', 'application/vnd.ms-excel'];

export type DriveErrorKind =
  /** File or folder does not exist, or is not visible to this account. */
  | 'NOT_FOUND'
  | 'FOLDER_UNAVAILABLE'
  /** The CSV is in neither the Incoming nor the Printed folder. */
  | 'MOVED_ELSEWHERE'
  /** The account is connected but may not change this file or folder. */
  | 'PERMISSION'
  | 'RATE_LIMIT'
  | 'SERVER'
  | 'NETWORK'
  | 'OTHER';

function kindForStatus(status: number): DriveErrorKind {
  if (status === 403) return 'PERMISSION';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 500) return 'SERVER';
  return 'OTHER';
}

/** statusCode is 0 when no HTTP response was received. */
export class DriveApiError extends Error {
  public readonly kind: DriveErrorKind;
  constructor(
    public readonly statusCode: number,
    message: string,
    kind?: DriveErrorKind,
  ) {
    super(`Drive API error ${statusCode}: ${message}`);
    this.name = 'DriveApiError';
    this.kind = kind ?? kindForStatus(statusCode);
  }
}

/**
 * EXPIRED: no valid token could be obtained silently.
 * SCOPE:   the token is valid but was granted without permission to change files.
 */
export type DriveAuthErrorKind = 'EXPIRED' | 'SCOPE';

/**
 * Thrown only when reconnecting the Google account can fix the problem.
 * The caller should show the "Reconnect Google Drive" UI.
 */
export class DriveAuthError extends Error {
  constructor(
    message: string,
    public readonly kind: DriveAuthErrorKind = 'EXPIRED',
  ) {
    super(message);
    this.name = 'DriveAuthError';
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async function fetchDriveRaw(
  url: string,
  accessToken: string,
  options?: RequestInit,
): Promise<Response> {
  try {
    return await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        ...(options?.headers ?? {}),
      },
    });
  } catch {
    console.warn(`[WinPrint][Drive] ${options?.method ?? 'GET'} got no response (network failure)`);
    throw new DriveApiError(0, 'No response from Google Drive.', 'NETWORK');
  }
}

/**
 * Get a valid access token. Throws DriveAuthError if the user must reconnect.
 */
async function requireAccessToken(): Promise<string> {
  let token: string | null = null;
  try {
    token = await GoogleAuthService.getValidDriveAccessToken();
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'TOKEN_NETWORK_ERROR') {
      throw new DriveApiError(0, 'Could not reach Google to renew access.', 'NETWORK');
    }
  }
  if (!token) {
    throw new DriveAuthError('Google Drive access could not be renewed silently.');
  }
  return token;
}

let renewalInFlight: Promise<string> | null = null;

/** Replace a token rejected with 401. Concurrent callers share one renewal. */
function renewAccessToken(rejectedToken: string): Promise<string> {
  if (!renewalInFlight) {
    renewalInFlight = (async () => {
      await GoogleAuthService.clearCachedAccessToken(rejectedToken);
      return requireAccessToken();
    })().finally(() => {
      renewalInFlight = null;
    });
  }
  return renewalInFlight;
}

const RATE_LIMIT_REASONS = [
  'rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded', 'quotaExceeded', 'sharingRateLimitExceeded',
];
// Google Cloud project / Workspace policy problems the user cannot fix by
// reconnecting or by changing folder sharing.
const CONFIGURATION_REASONS = ['accessNotConfigured', 'SERVICE_DISABLED', 'domainPolicy'];

/** Turn a non-OK response into a classified error, logging only safe fields. */
async function toDriveError(response: Response, method: string): Promise<Error> {
  let message = response.statusText;
  let reasons: string[] = [];
  try {
    const body = await response.json() as {
      error?: { message?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] };
    };
    message = body?.error?.message ?? message;
    reasons = [...(body?.error?.errors ?? []), ...(body?.error?.details ?? [])]
      .map(item => item?.reason)
      .filter((reason): reason is string => Boolean(reason));
  } catch {
    // The body is not always JSON.
  }

  const { status } = response;
  let error: DriveApiError | DriveAuthError;
  if (status === 401) {
    error = new DriveAuthError('Google Drive rejected the renewed access token.');
  } else if (status === 403 && (
    // Not to be confused with insufficientFilePermissions, which is about the
    // sharing settings of one file and is not fixed by reconnecting.
    reasons.includes('insufficientPermissions') ||
    reasons.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT') ||
    /insufficient authentication scopes/i.test(message)
  )) {
    error = new DriveAuthError('Google Drive access was granted without permission to change files.', 'SCOPE');
  } else if (status === 403 && reasons.some(reason => RATE_LIMIT_REASONS.includes(reason))) {
    error = new DriveApiError(status, message, 'RATE_LIMIT');
  } else if (status === 403 && reasons.some(reason => CONFIGURATION_REASONS.includes(reason))) {
    error = new DriveApiError(status, message, 'OTHER');
  } else {
    error = new DriveApiError(status, message);
  }
  // Never log the message: it can contain file names or IDs.
  console.warn(
    `[WinPrint][Drive] ${method} failed — status: ${status}, ` +
    `reason: ${reasons.join(',') || 'none'}, kind: ${error.kind}`,
  );
  return error;
}

/**
 * Execute a Drive REST request with automatic 401 recovery.
 *
 * Only 401 means the token is invalid. It is renewed silently and the request
 * is repeated exactly once; there is no loop. A 401 is rejected before Drive
 * acts on it, so repeating a move is safe.
 */
async function driveFetch(url: string, options?: RequestInit): Promise<Response> {
  const method = options?.method ?? 'GET';
  const token = await requireAccessToken();
  let response = await fetchDriveRaw(url, token, options);

  if (response.status === 401) {
    console.log(`[WinPrint][Drive] ${method} HTTP 401 — renewing access and retrying once`);
    // Consume the body so the connection can be reused
    try { await response.text(); } catch { /* ignore */ }
    response = await fetchDriveRaw(url, await renewAccessToken(token), options);
  }

  if (!response.ok) throw await toDriveError(response, method);
  return response;
}

async function driveRequest<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await driveFetch(url, options);
  try {
    return await response.json() as T;
  } catch {
    // The connection dropped while the reply was being read.
    throw new DriveApiError(0, 'Incomplete response from Google Drive.', 'NETWORK');
  }
}

// ---------------------------------------------------------------------------
// Public API — no accessToken parameter; token obtained internally
// ---------------------------------------------------------------------------

/**
 * List files in a Drive folder.
 *
 * @param folderId   - Drive folder ID to list
 * @param mimeFilter - Optional MIME type filter (e.g. 'text/csv')
 * @param pageToken  - For pagination
 */
export async function listFiles(
  folderId: string,
  mimeFilter?: string,
  pageToken?: string,
): Promise<DriveFileList> {
  let q = `'${folderId}' in parents and trashed = false`;
  if (mimeFilter) {
    q += ` and mimeType = '${mimeFilter}'`;
  }

  const params = new URLSearchParams({
    q,
    fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,size,parents)',
    pageSize: '100',
    orderBy: 'modifiedTime desc',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });

  if (pageToken) {
    params.set('pageToken', pageToken);
  }

  return driveRequest<DriveFileList>(
    `${DRIVE_API_BASE}/files?${params.toString()}`,
  );
}

/** List CSV exports, including Drive files labelled with Excel's legacy CSV MIME type. */
export async function listCsvFiles(
  folderId: string,
): Promise<DriveFile[]> {
  const files: DriveFile[] = [];
  let pageToken: string | undefined;

  do {
    const result = await listFiles(
      folderId,
      undefined,
      pageToken,
    );
    files.push(
      ...result.files.filter(
        file =>
          CSV_MIME_TYPES.includes(file.mimeType) ||
          file.name.toLowerCase().endsWith('.csv'),
      ),
    );
    pageToken = result.nextPageToken;
  } while (pageToken);

  return files;
}

/**
 * List folders inside a parent folder (or root if parentId is 'root').
 */
export async function listFolders(
  parentId: string = 'root',
): Promise<DriveFile[]> {
  const q = `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const params = new URLSearchParams({
    q,
    fields: 'files(id,name,mimeType,parents)',
    pageSize: '100',
    orderBy: 'name',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });

  const folders: DriveFile[] = [];
  let pageToken: string | undefined;

  do {
    if (pageToken) {
      params.set('pageToken', pageToken);
    }
    const result = await driveRequest<DriveFileList>(
      `${DRIVE_API_BASE}/files?${params.toString()}`,
    );
    folders.push(...result.files);
    pageToken = result.nextPageToken;
  } while (pageToken);

  return folders;
}

/**
 * Get file metadata.
 */
export async function getFileMetadata(
  fileId: string,
): Promise<DriveFile> {
  const params = new URLSearchParams({
    fields: 'id,name,mimeType,modifiedTime,size,parents,trashed',
    supportsAllDrives: 'true',
  });
  return driveRequest<DriveFile>(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?${params.toString()}`,
  );
}

/**
 * Download file content as a string (for CSV files).
 *
 * Uses Drive's alt=media endpoint for binary/text files.
 */
export async function downloadFileAsText(
  fileId: string,
): Promise<string> {
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`;
  const response = await driveFetch(url);
  try {
    return await response.text();
  } catch {
    throw new DriveApiError(0, 'Incomplete download from Google Drive.', 'NETWORK');
  }
}

/**
 * Move a file from one folder to another.
 */
export async function moveFile(
  fileId: string,
  currentParentId: string,
  newParentId: string,
): Promise<DriveFile> {
  const params = new URLSearchParams({
    addParents: newParentId,
    removeParents: currentParentId,
    fields: 'id,name,mimeType,parents',
    supportsAllDrives: 'true',
  });

  return driveRequest<DriveFile>(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?${params.toString()}`,
    { method: 'PATCH' },
  );
}
