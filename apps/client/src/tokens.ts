const light = {
  neutralBackground1: "#FFFFFF",
  neutralBackground2: "#F2ECE3",
  paper: "#FFF8EE",
  neutralForeground1: "#29212A",
  neutralForeground2: "#5B5051",
  fieldStroke: "#8A7C73",
  subtleStroke: "#E6D9C9",
  brandBackground: "#C43F0C",
  brandBackgroundHover: "#A93408",
  brandBackgroundPressed: "#8B2905",
  brandBackground2: "#DDF4E9",
  brandForeground: "#08604F",
  apricotBackground: "#FFE9D2",
  clay: "#A4370B",
  reviewBackground: "#FFF0BF",
  reviewForeground: "#714703",
  dangerBackground: "#B11B44",
  dangerBackgroundHover: "#921135",
  dangerForeground: "#A1143B",
  foregroundOnAccent: "#FFFFFF",
  focusStroke: "#211633",
  overlay: "rgba(33, 22, 34, 0.52)",
};

export type Palette = typeof light;

const dark: Palette = {
  neutralBackground1: "#2C2530",
  neutralBackground2: "#39313D",
  paper: "#1D1820",
  neutralForeground1: "#FFF7EC",
  neutralForeground2: "#D7C8CD",
  fieldStroke: "#9D8D99",
  subtleStroke: "#514350",
  brandBackground: "#FFA061",
  brandBackgroundHover: "#FFB782",
  brandBackgroundPressed: "#EF894A",
  brandBackground2: "#203F38",
  brandForeground: "#82E7C6",
  apricotBackground: "#4C3029",
  clay: "#FFAD76",
  reviewBackground: "#49371D",
  reviewForeground: "#FFDC8E",
  dangerBackground: "#FF91AE",
  dangerBackgroundHover: "#FFB3C7",
  dangerForeground: "#FFA5BE",
  foregroundOnAccent: "#261927",
  focusStroke: "#FFF5DB",
  overlay: "rgba(0, 0, 0, 0.68)",
};

export const palettes = { light, dark };

export const space = { xs: 4, s: 8, m: 12, l: 16, xl: 24, xxl: 32 } as const;
export const radius = { medium: 9, large: 16 } as const;

export const webField = (color: Palette, disabled?: boolean) => ({
  boxSizing: "border-box",
  width: "100%",
  minWidth: 0,
  minHeight: 44,
  padding: `${space.s}px ${space.m}px`,
  border: `1px solid ${disabled ? color.subtleStroke : color.fieldStroke}`,
  borderBottomWidth: 2,
  borderRadius: radius.medium,
  backgroundColor: disabled ? color.neutralBackground2 : color.neutralBackground1,
  color: disabled ? color.neutralForeground2 : color.neutralForeground1,
  opacity: 1,
  outlineColor: color.focusStroke,
  font: "16px/24px system-ui, sans-serif",
} as const);

export const webFocus = (color: Palette) => ({
  outlineColor: color.focusStroke,
  outlineStyle: "solid",
  outlineWidth: 2,
  outlineOffset: 2,
} as const);
