import { describe, expect, it } from "vitest";
import { isDatabaseOpenElsewhere } from "./databaseErrors";

describe("base locale déjà ouverte ailleurs", () => {
  it("reconnaît l'erreur du navigateur et elle seule", () => {
    expect(
      isDatabaseOpenElsewhere(
        "Failed to execute 'createSyncAccessHandle' on 'FileSystemFileHandle': Access Handles cannot be created if there is another open Access Handle or Writable stream associated with the same file.",
      ),
    ).toBe(true);
    expect(isDatabaseOpenElsewhere("NoModificationAllowedError: the file is locked")).toBe(true);
    expect(isDatabaseOpenElsewhere("SQLITE_CORRUPT: database disk image is malformed")).toBe(false);
    expect(isDatabaseOpenElsewhere("Failed to execute 'createSyncAccessHandle': The requested file could not be found.")).toBe(false);
  });
});
