import { useQuery } from "@tanstack/react-query";
import { getSnapshot } from "@/lib/database";
import { itemKeys } from "./keys";

export function useRivnoteQuery() {
  return useQuery({
    queryKey: itemKeys.all,
    queryFn: getSnapshot,
    networkMode: "always",
  });
}
