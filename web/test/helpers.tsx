import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, type RenderResult } from '@testing-library/react';
import {
  forwardRef,
  useId,
  type AnchorHTMLAttributes,
  type ReactElement,
  type ReactNode,
} from 'react';
import type { LabeledSelectProps } from '../src/components/ui/Select';
import { ToastProvider } from '../src/stores/toast';

const ROUTE_PARAMETER = /\$(\w+)/g;

const clients: QueryClient[] = [];

export function renderPage(
  element: ReactElement,
  options: { staleTime?: number } = {},
): RenderResult & { client: QueryClient } {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: options.staleTime ?? 0 } },
  });
  clients.push(client);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>
      <ToastProvider>{children}</ToastProvider>
    </QueryClientProvider>
  );
  return Object.assign(render(element, { wrapper }), { client });
}

export function clearClients(): void {
  clients.splice(0).forEach((client) => client.clear());
}

export function selectTab(name: string): void {
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0, ctrlKey: false });
}

export function changeField(label: string | RegExp, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

// Match the existing route tests: native selects avoid Radix's layout/pointer
// requirements in jsdom. Keep hints and disabled options for policy assertions.
export function NativeLabeledSelect<T extends string>({
  label,
  value,
  onValueChange,
  options,
  hint,
  disabled,
}: LabeledSelectProps<T>): ReactElement {
  const id = useId();
  return (
    <div>
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(event) => onValueChange(event.target.value as T)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
      {hint ? <p>{hint}</p> : null}
    </div>
  );
}

// Preserve concrete destinations and composed element props while rendering without a router.
type TestLinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & {
  to: string;
  params?: Record<string, string>;
};

export const TestLink = forwardRef<HTMLAnchorElement, TestLinkProps>(function TestLink(
  { to, params = {}, children, ...anchorProps },
  ref,
): ReactElement {
  const href = to.replace(ROUTE_PARAMETER, (_match, key: string) => params[key] ?? '');
  return (
    <a {...anchorProps} href={href} ref={ref}>
      {children}
    </a>
  );
});

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
