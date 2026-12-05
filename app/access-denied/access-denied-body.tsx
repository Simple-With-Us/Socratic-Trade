"use client";

import { buttonClass } from "../ui/primitives";

// A server component cannot call buttonClass, so the links are drawn here and the page
// passes the copy in as plain props.
export function AccessDeniedBody({
  paragraph,
  actions
}: {
  paragraph: string;
  actions: Array<{ label: string; href: string }>;
}) {
  return (
    <main className="grid min-h-screen place-items-center bg-bg px-6 text-center">
      <div className="max-w-md space-y-3">
        <h1 className="text-xl font-semibold text-fg">Access Denied</h1>
        <p className="text-sm text-muted">{paragraph}</p>
        <div className="flex flex-wrap justify-center gap-2 pt-2">
          {actions.map((action, index) => (
            <a
              key={action.href}
              href={action.href}
              className={buttonClass(index === 0 ? { variant: "primary" } : { variant: "ghost" })}
            >
              {action.label}
            </a>
          ))}
        </div>
      </div>
    </main>
  );
}
