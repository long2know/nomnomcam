import { Link, usePathname, type Href } from "expo-router";
import Head from "expo-router/head";
import { useEffect, useRef, useState, type ComponentRef, type ReactNode, type Ref } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { ActionSymbol, type SymbolName } from "./action-symbol";
import { createThemedStyles, useAppearance } from "./appearance";
import { buildRevision, buildStamp } from "./build-stamp";
import { PlateStamp } from "./plate-stamp";
import { radius, space, webFocus } from "./tokens";

export { PlateStamp };

type ActionProps = {
  children: string;
  label?: string;
  expanded?: boolean;
  ref?: Ref<ComponentRef<typeof Pressable>>;
  variant?: "primary" | "secondary" | "nav" | "tab" | "entry" | "danger" | "mode" | "tool" | "theme" | "skip";
  symbol?: SymbolName;
} & (
  | { href: Href; current?: boolean; onPress?: never; disabled?: never; selected?: never }
  | ({ selected?: boolean; href?: never; current?: never } & (
    | { onPress: () => void; disabled?: boolean }
    | { onPress?: never; disabled: true }
  ))
);

export function Action({ children, label, href, onPress, variant = "primary", current, disabled, selected, expanded, ref, symbol }: ActionProps) {
  const styles = useStyles();
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const primary = variant === "primary" || variant === "skip";
  const danger = variant === "danger";
  const filled = selected && variant !== "theme" && variant !== "tool";
  const iconOnly = symbol && variant === "theme";
  // Expo Router's asChild slot merges style objects, not Pressable style callbacks.
  const actionStyle = StyleSheet.flatten([
    styles.action,
    styles[variant],
    variant === "skip" && !focused && styles.offscreen,
    expanded !== undefined && styles.disclosure,
    primary && hovered && styles.primaryHover,
    primary && pressed && styles.primaryPressed,
    danger && (hovered || pressed) && styles.dangerHover,
    !primary && !danger && (hovered || pressed) && styles.hover,
    (current || selected && variant === "tool") && styles.current,
    filled && styles.selected,
    selected && variant === "theme" && styles.selectedTheme,
    focused && styles.focus,
    disabled && styles.disabled,
  ]);
  const pressable = (
    <Pressable
      ref={ref}
      accessibilityRole={href ? "link" : "button"}
      accessibilityLabel={label ?? (iconOnly ? children : undefined)}
      aria-current={current ? "page" : undefined}
      aria-pressed={selected}
      aria-expanded={expanded}
      accessibilityState={Platform.OS !== "web" && selected !== undefined ? { selected } : undefined}
      disabled={disabled}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={actionStyle}
    >
      {symbol && <ActionSymbol name={symbol} selected={selected} disabled={disabled} />}
      {!iconOnly && <Text style={[styles.actionText, variant === "entry" && styles.entryText, variant === "tab" && styles.tabText,
        variant === "tool" && styles.toolText, (current || selected && !filled) && styles.currentText,
        (primary || danger || filled) && styles.onColorText, disabled && styles.disabledText]}>
        {children}
      </Text>}
      {expanded !== undefined && <View aria-hidden accessibilityElementsHidden pointerEvents="none"
        style={[styles.chevron, expanded && styles.chevronUp, filled && styles.selectedChevron, disabled && styles.disabledChevron]} />}
    </Pressable>
  );
  return href ? <Link href={href} asChild>{pressable}</Link> : pressable;
}

export const accountHref = "/account" as const;

export function focusInView(target: { focus: () => void } | null, block: "nearest" | "start" | "center" = "nearest") {
  if (!target) return;
  target.focus();
  if ("scrollIntoView" in target && typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ block, inline: "nearest" });
  }
}

const navigation = [
  { href: "/", label: "Today" },
  { href: "/add-meal", label: "Add Meal" },
  { href: "/history", label: "History" },
] as const;

const webStampProps = Platform.OS === "web" && buildRevision ? { dataSet: { buildRevision } } : {};

export function SiteFrame({ children, badge, diary = false }: { children: ReactNode; badge?: string; diary?: boolean }) {
  const styles = useStyles();
  const path = usePathname();
  const { width } = useWindowDimensions();
  const compact = width < 600;
  const stacked = width < 900;
  const gutters = Platform.OS === "web" && width >= 1040 ? { paddingHorizontal: Math.min(80, Math.round(width * 0.035)) } : undefined;
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const main = useRef<ComponentRef<typeof View>>(null);

  useEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false });
  }, [path]);

  return (
    <ScrollView ref={scroll} nativeID="notebook-viewport" style={styles.viewport} keyboardShouldPersistTaps="handled">
      {Platform.OS === "web" && <Action variant="skip" onPress={() => focusInView(main.current, "start")}>Skip to content</Action>}
      <View role="banner" style={styles.banner}>
        <View style={[styles.bannerInner, gutters, compact && styles.compact, stacked && styles.compactBanner]}>
          <View style={styles.identity}>
            <PlateStamp />
            <View style={styles.wordmark}>
              <Text style={[styles.brand, compact && styles.compactBrand, width < 360 && styles.smallBrand]}>
                NomNom<Text style={styles.brandTail}>Cam</Text>
              </Text>
              <Text {...webStampProps} testID="build-stamp" style={styles.buildStamp}>{buildStamp}</Text>
            </View>
          </View>
          {stacked && <AppearanceChoices symbols={width < 520} />}
          <View role="navigation" accessibilityLabel="Primary" style={[styles.navigation, stacked && styles.compactNavigation]}>
            {navigation.map(({ href, label }) => (
              <View key={href} style={stacked ? styles.compactTab : styles.wideTab}>
                <Action href={diary ? { pathname: href, params: { diary: "1" } } : href} variant="tab"
                  current={path === href || href === "/history" && path.startsWith("/meal/")}>{label}</Action>
              </View>
            ))}
            <View style={stacked ? styles.compactTab : styles.wideTab}>
              <Action href={accountHref} variant="tab" current={path === accountHref}>Account</Action>
            </View>
          </View>
          {!stacked && <AppearanceChoices />}
        </View>
      </View>
      <View ref={main} role="main" tabIndex={-1} testID="notebook-frame" style={[styles.main, gutters, compact && styles.compact]}>{children}</View>
      {badge && (
        <View role="contentinfo" style={[styles.footer, gutters, compact && styles.compact]}>
          <View style={styles.footerRule}><Caption>{badge}</Caption></View>
        </View>
      )}
    </ScrollView>
  );
}

function AppearanceChoices({ symbols = false }: { symbols?: boolean }) {
  const styles = useStyles();
  const { preference, setPreference } = useAppearance();
  return (
    <View role="group" accessibilityLabel="Appearance" style={styles.appearance}>
      {([["system", "System"], ["light", "Light"], ["dark", "Dark"]] as const).map(([value, name]) => (
        <Action key={value} variant="theme" selected={preference === value} onPress={() => setPreference(value)}
          symbol={symbols ? value : undefined}>{name}</Action>
      ))}
    </View>
  );
}

export function Page({ title, eyebrow, description, meta, children }: {
  title: string; eyebrow?: string; description?: string; meta?: ReactNode; children: ReactNode;
}) {
  const styles = useStyles();
  const { width } = useWindowDimensions();
  return (
    <View style={[styles.page, width < 600 && styles.compactPage]}>
      <Head><title>{`${title} | NomNomCam`}</title></Head>
      <View style={[styles.intro, width >= 820 && styles.wideIntro]}>
        <View style={styles.title}>
          {eyebrow && <Kicker>{eyebrow}</Kicker>}
          <Heading level={1}>{title}</Heading>
        </View>
        {(description || meta) && <View style={[styles.meta, width >= 820 && styles.wideMeta]}>
          {description && <Body>{description}</Body>}
          {meta}
        </View>}
      </View>
      {children}
    </View>
  );
}

export function Heading({ level, children, id }: { level: 1 | 2 | 3; children: ReactNode; id?: string }) {
  const styles = useStyles();
  const compact = useWindowDimensions().width < 600;
  return (
    <Text nativeID={id} role="heading" aria-level={level} style={[styles[`heading${level}`], compact && level === 1 && styles.compactHeading]}>
      {children}
    </Text>
  );
}

export function Body({ children }: { children: ReactNode }) {
  const styles = useStyles();
  return <Text style={styles.body}>{children}</Text>;
}

export function Caption({ children, tone = "neutral", selectable }: { children: ReactNode; tone?: "neutral" | "error"; selectable?: boolean }) {
  const styles = useStyles();
  return <Text selectable={selectable} style={[styles.caption, tone === "error" && styles.errorText]}>{children}</Text>;
}

export function Message({ children, detail, error = false }: { children: ReactNode; detail?: string; error?: boolean }) {
  return (
    <View role={error ? "alert" : "status"}>
      <Caption tone={error ? "error" : "neutral"}>{children}</Caption>
      {detail && <Caption selectable>{detail}</Caption>}
    </View>
  );
}

export function Kicker({ children, tone }: { children: ReactNode; tone?: "review" }) {
  const styles = useStyles();
  return <Text style={[styles.kicker, tone === "review" && styles.reviewKicker]}>{children}</Text>;
}

export function Card({ children, testID }: { children: ReactNode; testID?: string }) {
  const styles = useStyles();
  const compact = useWindowDimensions().width < 600;
  return <View style={[styles.card, compact && styles.compactCard]} testID={testID}>{children}</View>;
}

export function LedgerSection({ children, testID }: { children: ReactNode; testID?: string }) {
  const styles = useStyles();
  return <View style={styles.ledgerSection} testID={testID}>{children}</View>;
}

export function NotebookGrid({ summary, detail, detailFirst = false }: { summary: ReactNode; detail: ReactNode; detailFirst?: boolean }) {
  const styles = useStyles();
  const wide = useWindowDimensions().width >= 820;
  const summaryColumn = <View key="summary" style={[styles.column, wide && styles.leftColumn]}>{summary}</View>;
  const detailColumn = <View key="detail" style={[styles.column, wide && styles.rightColumn]}>{detail}</View>;
  return (
    <View style={[styles.grid, wide && styles.gridWide]}>
      {detailFirst ? [detailColumn, summaryColumn] : [summaryColumn, detailColumn]}
    </View>
  );
}

export function ActionGroup({ children, segmented = false }: { children: ReactNode; segmented?: boolean }) {
  const styles = useStyles();
  return <View style={segmented ? styles.segments : styles.actionGroup}>{children}</View>;
}

export function Callout({ heading, children, action }: { heading: string; children: ReactNode; action?: ReactNode }) {
  const styles = useStyles();
  const wide = useWindowDimensions().width >= 680;
  return (
    <View style={[styles.callout, wide && styles.calloutWide]}>
      <View style={styles.calloutCopy}>
        <Heading level={2}>{heading}</Heading>
        <Body>{children}</Body>
      </View>
      {action}
    </View>
  );
}

const frame = { width: "100%", alignSelf: "center", paddingHorizontal: space.xl, ...(Platform.OS !== "web" && { maxWidth: 1040 }) } as const;
const editorial = Platform.select({ web: 'Georgia, "Times New Roman", serif', ios: "Georgia", default: "serif" });

const useStyles = createThemedStyles((color) => StyleSheet.create({
  viewport: {
    flex: 1,
    backgroundColor: color.paper,
  },
  banner: {
    backgroundColor: color.neutralBackground1,
    borderBottomWidth: 1,
    borderBottomColor: color.subtleStroke,
  },
  bannerInner: {
    ...frame,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    rowGap: space.xs,
    columnGap: space.l,
    paddingVertical: space.m,
  },
  compactBanner: {
    columnGap: 2,
    rowGap: 2,
    paddingTop: 6,
    paddingBottom: 0,
  },
  identity: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 44,
    flexShrink: 1,
  },
  wordmark: { minWidth: 0, flexShrink: 1 },
  brand: {
    color: color.neutralForeground1,
    fontFamily: editorial,
    fontSize: 27,
    fontWeight: "700",
    letterSpacing: -0.8,
    lineHeight: 30,
  },
  brandTail: { color: color.clay },
  compactBrand: { fontSize: 22, lineHeight: 24 },
  smallBrand: { fontSize: 18, lineHeight: 22 },
  buildStamp: {
    color: color.neutralForeground2,
    fontSize: 12,
    lineHeight: 16,
    fontVariant: ["tabular-nums"],
  },
  navigation: {
    flexDirection: "row",
    gap: 2,
  },
  compactNavigation: { width: "100%" },
  compactTab: { flex: 1, minWidth: 0 },
  wideTab: { minWidth: 94 },
  appearance: { flexDirection: "row", backgroundColor: color.neutralBackground2, padding: 2, borderRadius: radius.medium + 2 },
  main: {
    ...frame,
    paddingTop: space.xl,
  },
  footer: {
    ...frame,
    paddingTop: space.xxl,
    paddingBottom: space.xxl,
  },
  footerRule: {
    paddingTop: space.m,
    borderTopWidth: 1,
    borderTopColor: color.subtleStroke,
  },
  compact: {
    paddingHorizontal: space.l,
    paddingTop: space.m,
  },
  page: {
    gap: space.xl,
  },
  compactPage: { gap: space.l },
  intro: { gap: space.xs },
  wideIntro: { flexDirection: "row", alignItems: "flex-end", gap: space.xl },
  title: { flexShrink: 1, minWidth: 0, gap: 2 },
  meta: { flexShrink: 1, minWidth: 0, gap: space.xs },
  wideMeta: { maxWidth: "55%", paddingLeft: space.l, borderLeftWidth: 2, borderLeftColor: color.subtleStroke, marginBottom: space.xs },
  card: {
    gap: space.m,
    padding: space.xl,
    backgroundColor: color.neutralBackground1,
    borderWidth: 1,
    borderColor: color.subtleStroke,
    borderRadius: radius.large,
    ...(Platform.OS === "web" && { boxShadow: "0 3px 10px rgba(61, 37, 24, 0.05)" }),
  },
  compactCard: {
    gap: space.s,
    padding: 14,
  },
  ledgerSection: {
    minWidth: 0,
    gap: space.m,
    paddingTop: space.m,
    borderTopWidth: 1,
    borderTopColor: color.subtleStroke,
  },
  grid: {
    gap: space.l,
  },
  gridWide: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.xxl,
  },
  column: {
    gap: space.l,
    minWidth: 0,
  },
  leftColumn: { flex: 2 },
  rightColumn: { flex: 3 },
  actionGroup: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.s,
  },
  segments: {
    flexDirection: "row",
    gap: 2,
    padding: space.xs,
    borderRadius: radius.medium + space.xs,
    backgroundColor: color.neutralBackground1,
    borderWidth: 1,
    borderColor: color.subtleStroke,
  },
  callout: {
    flexDirection: "column",
    gap: space.m,
    justifyContent: "space-between",
    backgroundColor: color.apricotBackground,
    padding: space.l,
    borderRadius: radius.large,
  },
  calloutWide: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: space.xl,
  },
  calloutCopy: {
    flexShrink: 1,
    gap: space.xs,
  },
  heading1: {
    color: color.neutralForeground1,
    fontFamily: editorial,
    fontSize: 46,
    fontWeight: "700",
    lineHeight: 52,
    letterSpacing: -1.3,
  },
  compactHeading: {
    fontSize: 34,
    lineHeight: 38,
    letterSpacing: -0.8,
  },
  heading2: {
    color: color.neutralForeground1,
    fontSize: 20,
    fontWeight: "700",
    letterSpacing: -0.3,
    lineHeight: 26,
  },
  heading3: {
    color: color.neutralForeground1,
    fontSize: 16,
    fontWeight: "700",
    lineHeight: 22,
  },
  body: {
    maxWidth: 760,
    color: color.neutralForeground2,
    fontSize: 16,
    lineHeight: 24,
  },
  caption: {
    maxWidth: 760,
    color: color.neutralForeground2,
    fontSize: 14,
    lineHeight: 20,
  },
  errorText: {
    color: color.dangerForeground,
  },
  kicker: {
    color: color.clay,
    fontSize: 12,
    lineHeight: 18,
    fontWeight: "700",
    letterSpacing: 1.15,
    textTransform: "uppercase",
  },
  reviewKicker: { color: color.reviewForeground },
  action: {
    alignSelf: "flex-start",
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
    minWidth: 44,
    maxWidth: "100%",
    borderWidth: 1,
    borderColor: "transparent",
    borderRadius: radius.medium,
    paddingVertical: space.xs,
    paddingHorizontal: space.m,
  },
  actionText: {
    minWidth: 0,
    flexShrink: 1,
    color: color.brandForeground,
    fontSize: 14,
    fontWeight: "600",
    lineHeight: 20,
    textAlign: "center",
  },
  primary: {
    backgroundColor: color.brandBackground,
  },
  skip: { position: "absolute", left: space.l, top: space.l, backgroundColor: color.brandBackground },
  offscreen: { top: -100 },
  primaryHover: {
    backgroundColor: color.brandBackgroundHover,
  },
  primaryPressed: {
    backgroundColor: color.brandBackgroundPressed,
  },
  danger: {
    backgroundColor: color.dangerBackground,
  },
  dangerHover: {
    backgroundColor: color.dangerBackgroundHover,
  },
  onColorText: {
    color: color.foregroundOnAccent,
  },
  secondary: {
    backgroundColor: color.brandBackground2,
  },
  nav: {
    paddingHorizontal: space.xs,
  },
  disclosure: { flexDirection: "row", gap: space.s, paddingRight: space.s },
  chevron: { width: 8, height: 8, marginBottom: 3, borderRightWidth: 2, borderBottomWidth: 2, borderColor: color.brandForeground,
    transform: [{ rotate: "45deg" }] },
  chevronUp: { marginTop: 3, marginBottom: 0, transform: [{ rotate: "-135deg" }] },
  selectedChevron: { borderColor: color.foregroundOnAccent },
  disabledChevron: { borderColor: color.neutralForeground2 },
  tab: {
    alignSelf: "stretch",
    paddingHorizontal: 2,
    borderWidth: 0,
    borderBottomWidth: 3,
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
  },
  tabText: {
    color: color.neutralForeground1,
    fontSize: 14,
    ...(Platform.OS === "web" && { whiteSpace: "nowrap" as const }),
  },
  theme: { paddingHorizontal: 7 },
  selectedTheme: { backgroundColor: color.neutralBackground1 },
  mode: { alignSelf: "stretch", flex: 1, gap: 2, paddingHorizontal: 1 },
  tool: { paddingHorizontal: 1, borderBottomWidth: 2, alignSelf: "stretch" },
  toolText: { fontSize: 13, lineHeight: 17, ...(Platform.OS === "web" && { textWrap: "balance" as const }) },
  entry: {
    alignSelf: "flex-start",
    flexShrink: 1,
    paddingHorizontal: space.xs,
    marginLeft: -space.xs,
    paddingVertical: 0,
  },
  entryText: {
    fontSize: 18,
    lineHeight: 24,
    textAlign: "left",
    textDecorationLine: "underline",
    textDecorationColor: color.brandForeground,
  },
  hover: { borderColor: color.brandForeground, backgroundColor: color.neutralBackground2 },
  selected: { backgroundColor: color.brandForeground },
  current: { backgroundColor: color.apricotBackground, borderBottomColor: color.clay },
  currentText: { color: color.clay },
  focus: {
    zIndex: 1,
    ...(Platform.OS === "web" ? webFocus(color) : { borderColor: color.focusStroke }),
  },
  disabled: {
    backgroundColor: color.neutralBackground2,
    borderColor: color.subtleStroke,
  },
  disabledText: {
    color: color.neutralForeground2,
  },
}));
