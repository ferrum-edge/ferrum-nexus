import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AUTH_PLUGIN_LABELS, DEFAULT_PAGE_SIZE, type CatalogApi } from '@ferrum-nexus/shared';
import { queryKeys } from '../hooks/keys';
import { useCatalog } from '../hooks/useCatalog';
import { Badge } from '../components/ui/Badge';
import { Card, PageHeader } from '../components/ui/Card';
import { EmptyState } from '../components/ui/EmptyState';
import { QueryErrorState } from '../components/ui/QueryErrorState';
import { SearchInput } from '../components/ui/Input';
import { PaginationBar } from '../components/ui/DataTable';
import { StatusPill, VisibilityBadge } from '../components/ui/StatusPill';
import { initials } from '../lib/format';

const GRID = 'grid gap-4 md:grid-cols-2 xl:grid-cols-3';

function CatalogCard({ api }: { api: CatalogApi }): ReactElement {
  return (
    <Link
      to="/catalog/$slug"
      params={{ slug: api.slug }}
      className="fx-card fx-card-interactive flex flex-col gap-3 p-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-fg">{api.name}</h2>
          <p className="truncate font-mono text-xs text-fg-subtle">/{api.slug}</p>
        </div>
        <StatusPill status={api.access_state} />
      </div>

      <p className="line-clamp-3 text-sm leading-relaxed text-fg-muted">
        {api.description ?? 'No description provided.'}
      </p>

      <div className="mt-auto flex flex-col gap-2.5 border-t border-border pt-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge mono>v{api.version}</Badge>
          <Badge tone="info">{AUTH_PLUGIN_LABELS[api.auth_plugin]}</Badge>
          {api.agents ? <Badge tone="accent">AI agents</Badge> : null}
          {api.status === 'retired' ? (
            <Badge>Retired</Badge>
          ) : api.requestable ? (
            <Badge tone="accent">Requestable</Badge>
          ) : (
            <Badge>Open</Badge>
          )}
          {api.visibility === 'public' ? null : <VisibilityBadge visibility={api.visibility} />}
        </div>
        {api.owner ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              aria-hidden="true"
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-neutral-soft text-[0.6rem] font-semibold text-fg-muted ring-1 ring-border ring-inset"
            >
              {initials(api.owner.display_name)}
            </span>
            <span className="truncate text-xs text-fg-subtle">by {api.owner.display_name}</span>
          </div>
        ) : null}
      </div>
    </Link>
  );
}

/** Placeholder card shaped like a catalog entry, shown while the list loads. */
function CatalogCardSkeleton(): ReactElement {
  return (
    <div className="fx-card flex flex-col gap-3 p-4">
      <span className="fx-skeleton block h-4 w-2/5" />
      <span className="fx-skeleton block h-3 w-1/4" />
      <span className="fx-skeleton block h-3 w-full" />
      <span className="fx-skeleton block h-3 w-4/5" />
      <div className="mt-2 flex gap-1.5 border-t border-border pt-3">
        <span className="fx-skeleton block h-5 w-14 rounded-full" />
        <span className="fx-skeleton block h-5 w-20 rounded-full" />
      </div>
    </div>
  );
}

/** Browsable list of published APIs. */
export function CatalogPage(): ReactElement {
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const limit = DEFAULT_PAGE_SIZE;

  const queryClient = useQueryClient();
  const term = search.trim();
  const query = useCatalog({ limit, offset, ...(term ? { q: term } : {}) });

  const items = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  // The catalog can shrink between pages (an API retired, unlisted or
  // removed), leaving the page asked for past the end. Then the page moves to
  // the last page that still exists rather than claim nothing is published,
  // showing the loading state throughout. Only an answer fetched since the
  // user got here decides: a cached one (fresh for 30 seconds) is asked again
  // first, as the page may exist once more. Only an empty page counts, whatever
  // its count says: the stores count and read separately, so an API leaving
  // or arriving between the two leaves the count one off either way.
  const beyondTheEnd = query.isSuccess && offset > 0 && items.length === 0;
  const arrivedAt = useRef(0);
  useEffect(() => {
    arrivedAt.current = Date.now();
  }, [offset, term]);
  const { isFetching, dataUpdatedAt, refetch } = query;
  useEffect(() => {
    if (!beyondTheEnd || isFetching) return;
    if (dataUpdatedAt < arrivedAt.current) {
      void refetch();
      return;
    }
    // The last page the count leaves, and never this page again.
    const last = Math.max(0, Math.min((Math.ceil(total / limit) - 1) * limit, offset - limit));
    // That page may be cached from before the catalog shrank: fetch it anew.
    queryClient.removeQueries({
      queryKey: queryKeys.catalog.list({ limit, offset: last, ...(term ? { q: term } : {}) }),
      exact: true,
    });
    setOffset(last);
  }, [beyondTheEnd, isFetching, dataUpdatedAt, refetch, total, offset, limit, term, queryClient]);

  return (
    <>
      <PageHeader
        title="API catalog"
        description="Every API published on this portal that you are allowed to see."
      />

      <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <SearchInput
          placeholder="Search by name, slug or description"
          aria-label="Search the catalog"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setOffset(0);
          }}
        />
        {query.isPending || query.isError ? null : (
          <p className="text-xs text-fg-subtle tabular-nums">
            {total} {total === 1 ? 'API' : 'APIs'}
            {search.trim() ? ' matching' : null}
          </p>
        )}
      </div>

      {/* Pending includes a fetch paused while offline, which is not loading. */}
      {query.isPending || beyondTheEnd ? (
        <>
          <span role="status" className="sr-only">
            Loading catalog
          </span>
          <div className={GRID} aria-hidden="true">
            {Array.from({ length: 6 }, (_, index) => (
              <CatalogCardSkeleton key={index} />
            ))}
          </div>
        </>
      ) : query.isError ? (
        <Card>
          <QueryErrorState onRetry={() => query.refetch()} retrying={query.isFetching} />
        </Card>
      ) : items.length === 0 ? (
        <Card>
          <EmptyState
            icon="catalog"
            title="No APIs found"
            description={
              search
                ? 'No catalog entry matches your search.'
                : 'Nothing has been published to this portal yet.'
            }
          />
        </Card>
      ) : (
        <>
          <div className={GRID}>
            {items.map((api) => (
              <CatalogCard key={api.id} api={api} />
            ))}
          </div>
          {total > limit ? (
            <div className="fx-card mt-4">
              <PaginationBar
                offset={offset}
                limit={limit}
                total={total}
                onOffsetChange={setOffset}
              />
            </div>
          ) : null}
        </>
      )}
    </>
  );
}
