import type { ReactNode } from "react";

/** A Settings section folded closed until its heading is tapped. */
export function SettingsFold({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="settings-fold">
      <summary title={title}>
        <h3>{title}</h3>
      </summary>
      {children}
    </details>
  );
}
