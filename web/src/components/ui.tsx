// shadcn-style primitives on Radix, sized for a dense IDE layout.
import { ContextMenu, Dialog, DropdownMenu } from "radix-ui";
import { X } from "lucide-react";
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes } from "react";
import { cn } from "../lib";

export function Button({ className, variant = "default", ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "default" | "primary" | "ghost" | "danger" }) {
  return (
    <button
      {...p}
      className={cn(
        "inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-3 text-[13px] whitespace-nowrap select-none disabled:pointer-events-none disabled:opacity-40",
        variant === "default" && "border border-line bg-panel hover:bg-hover dark:border-[#4e5157]",
        variant === "primary" && "bg-accent text-accent-fg hover:brightness-110",
        variant === "danger" && "bg-danger text-white hover:brightness-110",
        variant === "ghost" && "hover:bg-hover",
        className,
      )}
    />
  );
}

export function IconButton({ className, active, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) {
  return (
    <button
      {...p}
      className={cn(
        "inline-flex size-6.5 shrink-0 items-center justify-center rounded-md text-fg/80 hover:bg-hover disabled:pointer-events-none disabled:opacity-35 [&_svg]:size-4",
        active && "bg-hover",
        className,
      )}
    />
  );
}

export function Input({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...p} className={cn("h-7 w-full rounded-md border border-line bg-editor px-2 outline-none placeholder:text-muted focus:border-accent dark:border-[#4e5157]", className)} />;
}

export function Select({ className, ...p }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...p} className={cn("h-6.5 rounded-md border border-line bg-panel px-1.5 outline-none hover:bg-hover focus:border-accent dark:border-[#4e5157]", className)} />;
}

export const Sep = () => <div className="mx-1 h-4 w-px shrink-0 bg-muted/30" />;

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-line px-1 font-mono text-[11px] text-muted">{children}</kbd>;
}

export function Modal({ open, onClose, title, children, footer, width = 560, modal = true }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; width?: number; modal?: boolean }) {
  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()} modal={modal}>
      <Dialog.Portal>
        {modal && <Dialog.Overlay className="fixed inset-0 z-40 bg-black/30" />}
        <Dialog.Content
          onInteractOutside={(e) => !modal && e.preventDefault()}
          aria-describedby={undefined}
          style={{ width }}
          className="fixed top-[12%] left-1/2 z-50 flex max-h-[76vh] max-w-[94vw] -translate-x-1/2 flex-col rounded-lg border border-line bg-panel shadow-2xl dark:border-[#4e5157]"
        >
          <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-4">
            <Dialog.Title className="flex-1 truncate font-semibold">{title}</Dialog.Title>
            <Dialog.Close asChild>
              <IconButton><X /></IconButton>
            </Dialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-4">{children}</div>
          {footer && <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-4 py-3">{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const menuContent = "z-50 min-w-48 rounded-lg border border-line bg-panel p-1 shadow-xl dark:border-[#4e5157]";
const menuItem = "flex h-7 cursor-default items-center gap-2 rounded px-2 outline-none select-none data-[disabled]:opacity-40 data-[highlighted]:bg-accent data-[highlighted]:text-accent-fg [&_svg]:size-4";

export const CM = {
  Root: ContextMenu.Root,
  Trigger: ContextMenu.Trigger,
  Content: ({ children }: { children: ReactNode }) => (
    <ContextMenu.Portal>
      <ContextMenu.Content className={menuContent}>{children}</ContextMenu.Content>
    </ContextMenu.Portal>
  ),
  Item: ({ children, onSelect, disabled, shortcut, danger }: { children: ReactNode; onSelect?: () => void; disabled?: boolean; shortcut?: string; danger?: boolean }) => (
    <ContextMenu.Item className={cn(menuItem, danger && "text-danger")} onSelect={onSelect} disabled={disabled}>
      {children}
      {shortcut && <span className="ml-auto pl-6 text-[11px] opacity-60">{shortcut}</span>}
    </ContextMenu.Item>
  ),
  Sub: ({ label, children }: { label: ReactNode; children: ReactNode }) => (
    <ContextMenu.Sub>
      <ContextMenu.SubTrigger className={cn(menuItem, "data-[state=open]:bg-hover")}>
        {label}
        <span className="ml-auto pl-6 text-[11px] opacity-60">▸</span>
      </ContextMenu.SubTrigger>
      <ContextMenu.Portal>
        <ContextMenu.SubContent className={menuContent}>{children}</ContextMenu.SubContent>
      </ContextMenu.Portal>
    </ContextMenu.Sub>
  ),
  Sep: () => <ContextMenu.Separator className="my-1 h-px bg-line dark:bg-[#4e5157]" />,
};

export const DM = {
  Root: DropdownMenu.Root,
  Trigger: DropdownMenu.Trigger,
  Content: ({ children, align = "start", onCloseAutoFocus }: { children: ReactNode; align?: "start" | "end"; onCloseAutoFocus?: (e: Event) => void }) => (
    <DropdownMenu.Portal>
      <DropdownMenu.Content align={align} sideOffset={4} className={menuContent} onCloseAutoFocus={onCloseAutoFocus}>{children}</DropdownMenu.Content>
    </DropdownMenu.Portal>
  ),
  Item: ({ children, onSelect, disabled, checked }: { children: ReactNode; onSelect?: () => void; disabled?: boolean; checked?: boolean }) => (
    <DropdownMenu.Item className={menuItem} onSelect={onSelect} disabled={disabled}>
      {checked !== undefined && <span className="w-3 text-center">{checked ? "✓" : ""}</span>}
      {children}
    </DropdownMenu.Item>
  ),
  Label: ({ children }: { children: ReactNode }) => <DropdownMenu.Label className="px-2 py-1 text-[11px] text-muted">{children}</DropdownMenu.Label>,
  Sep: () => <DropdownMenu.Separator className="my-1 h-px bg-line dark:bg-[#4e5157]" />,
};