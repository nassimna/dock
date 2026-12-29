import { useMutation } from "@tanstack/react-query";
import { type DataCommand } from "@rivnote/contracts";
import { execute } from "./actions";

export { useRivnoteQuery as useRivnote } from "@/features/items/queries/queries";

export function useCommand() {
  return useMutation({
    mutationFn: async (command: DataCommand) => execute(command),
  });
}
