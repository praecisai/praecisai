'use client';

import { useEffect } from 'react';

/**
 * Console shortcut: `cto.praecisai` returns the name, `cto.linkedin` and
 * `cto.github` return the profile links. Nothing is printed on load. Defined
 * when the browser is idle so it never touches page load.
 */
export function ConsoleCard() {
  useEffect(() => {
    const install = () => {
      const w = window as unknown as Record<string, unknown>;
      if ('cto' in w) return;
      Object.defineProperty(w, 'cto', {
        configurable: true,
        value: {
          praecisai: 'Viraj Walavalkar, CTO, PraecisAI · cto@praecisai.in',
          linkedin: 'https://www.linkedin.com/in/viraj-walavalkar/',
          github: 'https://github.com/Viraj2722',
        },
      });
    };

    const idle = (window as any).requestIdleCallback as undefined | ((cb: () => void) => number);
    if (idle) idle(install);
    else setTimeout(install, 1500);
  }, []);

  return null;
}
