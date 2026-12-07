import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Platform, useColorScheme } from "react-native";
import { palettes, type Palette } from "./tokens";

type Scheme = keyof typeof palettes;
export type AppearancePreference = "system" | Scheme;

const storageKey = "nomnomcam.appearance";
const AppearanceContext = createContext<{
  preference: AppearancePreference;
  scheme: Scheme;
  setPreference: (next: AppearancePreference) => void;
} | null>(null);

function readPreference(): AppearancePreference {
  if (Platform.OS === "web" && typeof window !== "undefined") {
    try {
      const saved = window.localStorage.getItem(storageKey);
      if (saved === "light" || saved === "dark") return saved;
    } catch { /* Storage is optional. */ }
  }
  return "system";
}

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState(readPreference);
  const system = useColorScheme();
  const scheme = preference === "system" ? system === "dark" ? "dark" : "light" : preference;
  const paper = palettes[scheme].paper;

  useEffect(() => {
    if (Platform.OS !== "web") return;
    const root = document.documentElement;
    root.style.colorScheme = scheme;
    root.style.backgroundColor = paper;
    return () => {
      root.style.removeProperty("color-scheme");
      root.style.removeProperty("background-color");
    };
  }, [paper, scheme]);

  function choose(next: AppearancePreference) {
    setPreference(next);
    if (Platform.OS === "web") {
      try {
        if (next === "system") window.localStorage.removeItem(storageKey);
        else window.localStorage.setItem(storageKey, next);
      } catch { /* The preference still works for this page. */ }
    }
  }

  return <AppearanceContext.Provider value={{ preference, scheme, setPreference: choose }}>{children}</AppearanceContext.Provider>;
}

export function useAppearance() {
  const value = useContext(AppearanceContext);
  if (!value) throw new Error("An AppearanceProvider is required.");
  return value;
}

export function usePalette() {
  return palettes[useAppearance().scheme];
}

export function createThemedStyles<T>(create: (palette: Palette) => T) {
  const styles = { light: create(palettes.light), dark: create(palettes.dark) };
  return function useThemedStyles() {
    return styles[useAppearance().scheme];
  };
}
