"use client";

import * as TabsPrimitive from "@radix-ui/react-tabs";
import type * as React from "react";

import { cn } from "@/lib/utils";

// shadcn-style Tabs primitives wrapping @radix-ui/react-tabs (new-york variant).
// Keeps the same slot/cn pattern as the other ui/ components in this project.

function Tabs({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      className={cn("flex flex-col gap-2", className)}
      {...props}
    />
  );
}

function TabsList({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      className={cn(
        // No grey container: a clean, roomy row of tabs separated from content
        // by a bottom border so the active tab can stand on its own.
        "text-muted-foreground flex items-center justify-start gap-2 border-b",
        className,
      )}
      {...props}
    />
  );
}

function TabsTrigger({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        // Larger, roomier tabs with bigger hit targets and a 2px underline that
        // doubles as the active indicator (overlaps the list's bottom border).
        "inline-flex items-center justify-center gap-2 whitespace-nowrap px-4 py-3 text-base font-medium",
        "-mb-px border-b-2 border-transparent [&>svg]:size-5",
        "ring-offset-background transition-colors",
        "hover:text-foreground",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
        "disabled:pointer-events-none disabled:opacity-50",
        // Active tab gets color: primary text + matching underline.
        "data-[state=active]:text-primary data-[state=active]:border-primary",
        className,
      )}
      {...props}
    />
  );
}

function TabsContent({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn(
        "ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
        className,
      )}
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent };
