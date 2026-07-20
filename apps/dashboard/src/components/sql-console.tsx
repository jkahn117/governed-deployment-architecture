"use client";

import { useState, useTransition } from "react";
import type { QueryAppDatabaseResponse } from "@gda/contracts";
import { Database } from "lucide-react";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { queryAppDatabaseAction } from "@/lib/actions";

const QUICK_SQL_ACTIONS = [
  {
    label: "List tables",
    sql: "select name from sqlite_schema where type = 'table' and name not like 'sqlite_%' order by name;",
  },
  {
    label: "Show schema",
    sql: "select name, sql from sqlite_schema where type in ('table', 'index') and name not like 'sqlite_%' order by type, name;",
  },
  {
    label: "Preview products",
    sql: "select * from products limit 20;",
  },
] as const;

// Governed SQL console for a worker-app's platform-provisioned D1 database.
//
// This is the end-user "SQL client" surface from ADR-0003: it relays SQL through
// the control plane's governed query operation (the only credentialed path to the
// per-app database), so the user reads and edits their app's data without any
// access to the platform account. It performs a one-shot fetch on Run — no
// polling — consistent with the dashboard's live-update rules.
export function SqlConsole({ appId }: { appId: string }) {
  const [sql, setSql] = useState("select * from products;");
  const [result, setResult] = useState<QueryAppDatabaseResponse | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [pending, startTransition] = useTransition();

  // Run the current SQL against this app's database via the server action.
  const run = () => {
    setError(undefined);
    startTransition(async () => {
      const response = await queryAppDatabaseAction(appId, sql);

      if (response.ok) {
        setResult(response.data);
      } else {
        setResult(undefined);
        setError(`${response.error} (status ${response.status})`);
      }
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <span className="flex size-7 items-center justify-center rounded-md bg-cyan-500/10 text-cyan-600 dark:text-cyan-400">
            <Database className="size-4" />
          </span>
          Database console
        </CardTitle>
        <CardDescription>
          Run SQL against this app&apos;s isolated database. Queries are governed by
          the control plane; schema-destructive statements and broad deletes are
          blocked before execution.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_12rem]">
          <textarea
            value={sql}
            onChange={(event) => setSql(event.target.value)}
            spellCheck={false}
            rows={4}
            className="border-input bg-background focus-visible:ring-ring w-full resize-y rounded-md border px-3 py-2 font-mono text-xs focus-visible:ring-1 focus-visible:outline-none"
            placeholder="select * from products;"
          />
          <div className="rounded-md border bg-muted/30 p-2">
            <p className="text-muted-foreground mb-2 text-xs font-medium">
              Quick SQL
            </p>
            <div className="flex flex-col gap-1">
              {QUICK_SQL_ACTIONS.map((action) => (
                <button
                  key={action.label}
                  type="button"
                  onClick={() => setSql(action.sql)}
                  className="hover:bg-accent hover:text-accent-foreground rounded-sm px-2 py-1 text-left text-xs text-muted-foreground transition-colors"
                >
                  {action.label}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <Button onClick={run} disabled={pending || sql.trim().length === 0} size="sm">
            {pending ? "Running…" : "Run"}
          </Button>
          <span className="text-muted-foreground text-xs">
            Multiple statements may be separated by semicolons. DELETE requires a WHERE clause.
          </span>
        </div>

        {error ? <p className="text-destructive break-all">{error}</p> : null}

        {result?.statements.map((statement, index) => (
          <StatementResult key={index} statement={statement} index={index} />
        ))}
      </CardContent>
    </Card>
  );
}

// Renders one executed statement: a result-row table for reads, or a written-row
// summary for writes.
function StatementResult({
  statement,
  index,
}: {
  statement: QueryAppDatabaseResponse["statements"][number];
  index: number;
}) {
  // Column order is derived from the first row's keys (D1 returns row objects).
  const columns = statement.results[0] ? Object.keys(statement.results[0]) : [];

  if (statement.results.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        Statement {index + 1}: ok
        {statement.rowsWritten !== undefined ? ` — ${statement.rowsWritten} row(s) written` : ""}
      </p>
    );
  }

  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full text-left text-xs">
        <thead className="bg-muted/40">
          <tr>
            {columns.map((column) => (
              <th key={column} className="px-3 py-2 font-medium">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {statement.results.map((row, rowIndex) => (
            <tr key={rowIndex} className="border-t">
              {columns.map((column) => (
                <td key={column} className="px-3 py-2 font-mono">
                  {formatCell(row[column])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Renders a D1 cell value as readable text (null, primitives, or JSON).
function formatCell(value: unknown): string {
  if (value === null || value === undefined) {
    return "∅";
  }

  if (typeof value === "object") {
    return JSON.stringify(value);
  }

  return String(value);
}
