// src/shared/Icon/Icon.tsx
"use client";

import React, { useEffect, useState } from 'react';
import { defineCustomElement } from 'ionicons/components/ion-icon.js';

export interface IconProps {
  icon: string;
  className?: string;
  style?: React.CSSProperties;
  color?: string;
  size?: string;
  slot?: string;
  onClick?: React.MouseEventHandler<HTMLElement>;
}

// React 19: teach TypeScript about the <ion-icon> custom element, which the
// ionicons package registers (see ensureIonIconDefined below). Without this,
// <ion-icon> is not a known JSX intrinsic.
declare module 'react/jsx-runtime' {
  namespace JSX {
    interface IntrinsicElements {
      'ion-icon': React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
        icon?: string;
        color?: string;
        size?: string;
      };
    }
  }
}

// Cold-start: icons used to come from the Ionic React package, which dragged
// the whole ~1 MB Ionic framework into the first JavaScript chunk and made
// the app sit on the splash screen for ~30 s on a cold start. The app only ever used
// Ionic for icons (plus IonContent/IonSpinner on the login screen, now plain
// HTML), so the icon element is registered straight from the ionicons
// package instead. Same element, same SVG data, no framework.
let elementDefined = false;

function ensureIonIconDefined() {
  if (!elementDefined) {
    defineCustomElement();
    elementDefined = true;
  }
}

// IonIcon renders a Stencil custom element (<ion-icon>) that attaches
// role="img" and class="md hydrated" asynchronously in the browser.
// Rendering it on SSR causes hydration mismatch errors.
// This component mounts on client only, rendering a stable placeholder on SSR.
export const IonIcon: React.FC<IconProps> = ({ icon, className, style, color, size, slot, onClick, ...rest }) => {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    ensureIonIconDefined();
    setMounted(true);
  }, []);

  if (!mounted) {
    return (
      <span
        aria-hidden="true"
        className={className}
        style={{
          width: '1em',
          height: '1em',
          display: 'inline-block',
          verticalAlign: 'middle',
          ...style,
        }}
      />
    );
  }

  return (
    <ion-icon
      icon={icon}
      className={className}
      style={style}
      color={color}
      size={size}
      slot={slot}
      onClick={onClick}
      {...rest}
    />
  );
};

export default IonIcon;
