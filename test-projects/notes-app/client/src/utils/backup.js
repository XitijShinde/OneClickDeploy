// Saves a copy of the notes list for the developer.
const BACKUP_DIR = "C:\\Users\\kshitij\\Desktop\\notes-backup";

export function backupPath(fileName) {
  return `${BACKUP_DIR}\\${fileName}`;
}
