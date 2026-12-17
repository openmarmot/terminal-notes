/** Same palette the GTK app shipped, so saved sessions stay recognizable. */
export const DEFAULT_ICON = "💻";

export const TAB_ICONS: ReadonlyArray<{ emoji: string; label: string }> = [
  { emoji: "💻", label: "Terminal" },
  { emoji: "🐳", label: "Docker" },
  { emoji: "☸️", label: "Kubernetes" },
  { emoji: "🚀", label: "Deploy" },
  { emoji: "🔧", label: "Dev / tools" },
  { emoji: "🌐", label: "Web / server" },
  { emoji: "🤖", label: "AI" },
  { emoji: "📦", label: "Packages" },
  { emoji: "🗄️", label: "Database" },
  { emoji: "🔍", label: "Debug / logs" },
  { emoji: "📝", label: "Notes / docs" },
  { emoji: "🔥", label: "Prod / hot" },
  { emoji: "🧪", label: "Test / staging" },
  { emoji: "⚙️", label: "Config" },
  { emoji: "🔐", label: "Root / secrets" },
  { emoji: "📡", label: "Network" },
  { emoji: "☁️", label: "Cloud" },
  { emoji: "📊", label: "Metrics" },
  { emoji: "📈", label: "Monitor" },
  { emoji: "🖥️", label: "System" },
  { emoji: "🏠", label: "Home / local" },
  { emoji: "⚡", label: "Quick task" },
  { emoji: "🐛", label: "Bugfix" },
  { emoji: "🎮", label: "Other" },
];

/** Allow a saved custom emoji, including ones that are not in the palette. */
export function normalizeIcon(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_ICON;
  const trimmed = value.trim().replace(/[\u0000-\u001F\u007F]/g, "");
  if (!trimmed) return DEFAULT_ICON;
  const chars = Array.from(trimmed);
  if (chars.length > 8) return chars.slice(0, 8).join("");
  return trimmed;
}
