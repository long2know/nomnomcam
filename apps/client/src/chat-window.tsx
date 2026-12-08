import type { ReactNode } from "react";

export type ChatWindowProps = {
  active: boolean;
  children: (floating: boolean, controls: ReactNode) => ReactNode;
};

export function ChatWindow({ children }: ChatWindowProps) {
  return children(false, null);
}
