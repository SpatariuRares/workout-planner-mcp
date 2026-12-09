import type { FakeVault } from "@app/services/exercise/__tests__/FakeVault";
import type { WorkoutNotes } from "../workoutNotes";

/** The notes of a FakeVault, as the server reads them */
export function fakeVaultNotes(vault: FakeVault): WorkoutNotes {
  return {
    paths: () => vault.app.vault.getMarkdownFiles().map((file) => file.path),
    read: (path) => vault.app.vault.read(vault.file(path)),
  };
}
