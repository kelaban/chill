import { FocusContext, useFocusable, type FocusableComponentLayout, type FocusDetails } from "@noriginmedia/norigin-spatial-navigation";
import { type CSSProperties, type ReactNode, useCallback } from "react";
import { isTouch } from "../device";

/**
 * Keep the focused element on screen: rows scroll sideways, the page scrolls to
 * the row. Only for D-pad focus: a pointer hover must never scroll, or the page
 * slides under the pointer, the next card gets hovered, and it runs away.
 */
export function scrollIntoViewSoft(node: HTMLElement | null | undefined) {
  if (!node || isTouch()) return; // on a phone, only a finger scrolls
  node.scrollIntoView({ block: "nearest", inline: "nearest" });
  const row = node.closest("[data-row]") as HTMLElement | null;
  if (row) row.scrollIntoView({ block: "center" });
}

interface Props {
  children: ReactNode | ((focused: boolean) => ReactNode);
  onEnter?: () => void;
  onFocus?: () => void;
  className?: string;
  focusedClassName?: string;
  style?: CSSProperties;
  focusKey?: string;
  as?: "div" | "button";
  testId?: string;
  label?: string;
}

/**
 * One focusable thing: D-pad focus via norigin, Magic Remote pointer via mouse
 * events (hover focuses, click activates), touch/click on phones.
 */
export function Focusable({ children, onEnter, onFocus, className = "", focusedClassName = "is-focused", style, focusKey, testId, label }: Props) {
  const touch = isTouch();
  const { ref, focused: hasFocus, focusSelf } = useFocusable({
    focusKey,
    onEnterPress: () => onEnter?.(),
    onFocus: (layout: FocusableComponentLayout, _props: object, details: FocusDetails) => {
      if (!details?.pointer) scrollIntoViewSoft(layout.node as HTMLElement);
      onFocus?.();
    },
  });
  const focused = hasFocus && !touch; // a finger needs no highlight
  const click = useCallback(() => {
    focusSelf({ pointer: touch });
    onEnter?.();
  }, [focusSelf, onEnter, touch]);
  return (
    <div
      ref={ref}
      role="button"
      tabIndex={-1}
      aria-label={label}
      data-testid={testId}
      data-focused={focused ? "true" : undefined}
      className={`${className} ${focused ? focusedClassName : ""}`}
      style={style}
      onMouseEnter={touch ? undefined : () => focusSelf({ pointer: true })}
      onClick={click}
    >
      {typeof children === "function" ? children(focused) : children}
    </div>
  );
}

/** A focus container that remembers its last focused child (rows, menus). */
export function FocusGroup({
  children, focusKey, className, testId, boundary, innerRef, scrollKey,
}: { children: ReactNode; focusKey?: string; className?: string; testId?: string; boundary?: boolean; innerRef?: (el: HTMLDivElement | null) => void; /** Remember this scroller's position for Back. */ scrollKey?: string }) {
  const { ref, focusKey: key } = useFocusable({ focusKey, saveLastFocusedChild: true, trackChildren: true, isFocusBoundary: boundary });
  return (
    <FocusContext.Provider value={key}>
      <div
        ref={(el) => {
          (ref as { current: HTMLDivElement | null }).current = el;
          innerRef?.(el);
        }}
        className={className}
        data-testid={testId}
        data-scroll-key={scrollKey}
      >
        {children}
      </div>
    </FocusContext.Provider>
  );
}
