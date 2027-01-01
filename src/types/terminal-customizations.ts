import type { HookCommand, HookEvent } from "@/hooks/types";
import type { SaveLocation } from "@/hooks/writer";

export type HookChange =
  | { action: "set-disabled"; disabled: boolean }
  | {
      action: "add";
      event: HookEvent;
      location: SaveLocation;
      matcher?: string;
      command: string;
    }
  | { action: "remove"; event: HookEvent; id: string };

export type HookSettingsView = {
  disabled: boolean;
  locations: SaveLocation[];
  events: {
    event: HookEvent;
    acceptsMatcher: boolean;
    hooks: {
      id: string;
      source: SaveLocation;
      matcher?: string;
      commands: HookCommand[];
    }[];
  }[];
};

export type StatuslinePanels = {
  primary: string[];
  below: string[];
  above: string[];
  product: string[];
};
