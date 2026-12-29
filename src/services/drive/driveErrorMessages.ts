/**
 * driveErrorMessages.ts — plain-language text for Google Drive failures.
 *
 * Raw API messages, status codes and IDs are for the logs, never for the UI.
 */

import { DriveApiError, DriveAuthError } from './DriveClient';
import type { DriveAuthErrorKind, DriveErrorKind } from './DriveClient';

const MESSAGES: Record<DriveErrorKind | DriveAuthErrorKind, string> = {
  EXPIRED: 'The Google Drive connection has expired. Tap Reconnect Google Drive to continue.',
  SCOPE:
    'WinPrint has not been given permission to move files in Google Drive. ' +
    'Tap Reconnect Google Drive and allow access.',
  PERMISSION:
    'This Google account cannot change this file or folder. ' +
    'Ask the folder owner for Editor access to the Incoming and Printed folders, then try again.',
  NOT_FOUND: 'The file or folder was not found in Google Drive. It may have been deleted or is no longer shared with you.',
  FOLDER_UNAVAILABLE:
    'The Printed folder was not found in Google Drive. Choose the Printed folder again in Settings, then try again.',
  MOVED_ELSEWHERE:
    'The file is no longer in the Incoming folder. Check where it is in Google Drive, move it back if needed, then try again.',
  RATE_LIMIT: 'Google Drive is busy right now. Wait a few minutes, then try again.',
  SERVER: 'Google Drive is temporarily unavailable. Try again in a few minutes.',
  NETWORK: 'Could not reach Google Drive. Check the internet connection, then try again.',
  OTHER: 'Google Drive could not complete the request. Try again, and contact support if it keeps happening.',
};

/** User-facing text for a Drive failure; other errors keep their own message. */
export function driveErrorMessage(error: unknown, fallback = 'Something went wrong. Try again.'): string {
  if (error instanceof DriveAuthError || error instanceof DriveApiError) return MESSAGES[error.kind];
  return (error as { message?: string } | null)?.message || fallback;
}
