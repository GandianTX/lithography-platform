// src/shared/ui/workspace-section-nav/index.tsx

import { Link } from 'react-router';

type SectionLink = {
  current: boolean;
  label: string;
  to: string;
};

/** Consolidated pages reuse the AI shell's existing top navigation styling. */
export function WorkspaceSectionNav({
  sections,
  title,
}: {
  sections: readonly SectionLink[];
  title: string;
}) {
  return (
    <header className="ai-shell-header flex-wrap">
      <h1 className="ai-shell-title">{title}</h1>
      <nav aria-label={title} className="ai-shell-nav flex-wrap">
        {sections.map((section) => (
          <Link
            aria-current={section.current ? 'page' : undefined}
            className="ai-shell-tab"
            key={section.to}
            to={section.to}
          >
            {section.label}
          </Link>
        ))}
      </nav>
    </header>
  );
}
