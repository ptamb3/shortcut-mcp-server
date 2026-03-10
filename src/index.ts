import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const SHORTCUT_API_BASE_URL = "https://api.app.shortcut.com/api/v3";
const SHORTCUT_API_TOKEN = process.env.SHORTCUT_API_TOKEN ?? "";
const CONFIRM_WRITE_PHRASE = "CONFIRM_WRITE";

if (!SHORTCUT_API_TOKEN) {
  throw new Error("Missing SHORTCUT_API_TOKEN environment variable.");
}

type ShortcutRequestOptions = {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
};

type MutationGuardOptions = {
  action: string;
  confirm?: string;
  dry_run?: boolean;
  path: string;
  method: "POST" | "PUT" | "DELETE";
  body?: unknown;
};

type WorkflowState = {
  id: number;
  name: string;
};

type Workflow = {
  name: string;
  states: WorkflowState[];
};

async function shortcutRequest<T>(
  path: string,
  options: ShortcutRequestOptions = {},
): Promise<T> {
  const response = await fetch(`${SHORTCUT_API_BASE_URL}${path}`, {
    method: options.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      "Shortcut-Token": SHORTCUT_API_TOKEN,
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Shortcut API error (${response.status}): ${text}`);
  }

  if (response.status === 204) {
    return { deleted: true } as T;
  }

  return (await response.json()) as T;
}

function ok(result: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(result, null, 2),
      },
    ],
  };
}

function fail(error: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: error instanceof Error ? error.message : "Unknown error",
      },
    ],
    isError: true,
  };
}

function requireConfirm(action: string, confirm?: string) {
  if (confirm !== CONFIRM_WRITE_PHRASE) {
    throw new Error(
      `Refusing to ${action}. Re-run with confirm="${CONFIRM_WRITE_PHRASE}" (or dry_run=true to preview).`,
    );
  }
}

function requireArchiveConfirm(
  resource: string,
  archived: boolean | undefined,
  confirm_archive: boolean | undefined,
) {
  if (archived && !confirm_archive) {
    throw new Error(
      `Refusing to archive ${resource}. Re-run with confirm_archive=true and confirm="CONFIRM_WRITE".`,
    );
  }
}

function rejectDryRunForReadTool(toolName: string, dry_run?: boolean) {
  if (dry_run) {
    throw new Error(
      `dry_run is only supported for write tools. Remove dry_run from ${toolName}.`,
    );
  }
}

async function runMutationWithGuard(options: MutationGuardOptions) {
  if (options.dry_run) {
    return ok({
      dry_run: true,
      action: options.action,
      request: {
        method: options.method,
        path: options.path,
        body: options.body,
      },
    });
  }

  requireConfirm(options.action, options.confirm);
  const result = await shortcutRequest<unknown>(options.path, {
    method: options.method,
    body: options.body,
  });
  return ok(result);
}

const server = new McpServer({
  name: "shortcut-mcp-server",
  version: "1.0.0",
});

server.registerTool(
  "search_stories",
  {
    title: "Search Shortcut Stories",
    description: "Search Shortcut stories with Shortcut query syntax.",
    inputSchema: {
      query: z.string().min(1).describe("Shortcut search query"),
      page_size: z.number().int().min(1).max(25).optional(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ query, page_size, dry_run }) => {
    try {
      rejectDryRunForReadTool("search_stories", dry_run);
      const params = new URLSearchParams({ query });
      if (page_size) params.set("page_size", String(page_size));
      const result = await shortcutRequest<unknown>(
        `/search/stories?${params.toString()}`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "get_story",
  {
    title: "Get Shortcut Story",
    description: "Get a Shortcut story by numeric story ID.",
    inputSchema: {
      story_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("get_story", dry_run);
      const result = await shortcutRequest<unknown>(`/stories/${story_id}`);
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "create_story",
  {
    title: "Create Shortcut Story",
    description: "Create a new Shortcut story in a project.",
    inputSchema: {
      name: z.string().min(1),
      project_id: z.number().int().positive(),
      description: z.string().optional(),
      story_type: z
        .enum(["feature", "bug", "chore"])
        .optional()
        .describe("Defaults to feature"),
      estimate: z.number().int().nonnegative().optional(),
      owner_ids: z.array(z.string()).optional(),
      follower_ids: z.array(z.string()).optional().describe("Member UUIDs to add as watchers/followers"),
      label_ids: z.array(z.number().int().positive()).optional(),
      epic_id: z.number().int().positive().optional(),
      iteration_id: z.number().int().positive().optional(),
      requested_by_id: z.string().optional(),
      deadline: z.string().optional().describe("ISO 8601 date for the story deadline, e.g. 2026-03-13T23:59:59Z"),
      custom_fields: z.array(z.object({
        field_id: z.string(),
        value_id: z.string(),
      })).optional().describe("Custom field values, e.g. priority"),
      confirm: z.string().optional().describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ confirm, dry_run, ...input }) => {
    try {
      return await runMutationWithGuard({
        action: "create story",
        confirm,
        dry_run,
        method: "POST",
        path: "/stories",
        body: {
          ...input,
          story_type: input.story_type ?? "feature",
        },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "update_story",
  {
    title: "Update Shortcut Story",
    description: "Update fields on an existing Shortcut story.",
    inputSchema: {
      story_id: z.number().int().positive(),
      name: z.string().min(1).optional(),
      description: z.string().optional(),
      estimate: z.number().int().nonnegative().optional(),
      owner_ids: z.array(z.string()).optional(),
      follower_ids: z.array(z.string()).optional(),
      workflow_state_id: z.number().int().positive().optional(),
      label_ids: z.array(z.number().int().positive()).optional(),
      archived: z.boolean().optional(),
      confirm_archive: z.boolean().optional(),
      confirm: z.string().optional().describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, confirm, dry_run, confirm_archive, ...updates }) => {
    try {
      requireArchiveConfirm("story", updates.archived, confirm_archive);
      return await runMutationWithGuard({
        action: "update story",
        confirm,
        dry_run,
        method: "PUT",
        path: `/stories/${story_id}`,
        body: updates,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "transition_story_state",
  {
    title: "Transition Story State",
    description:
      "Move a story to a new workflow state using either state ID or state name.",
    inputSchema: {
      story_id: z.number().int().positive(),
      workflow_state_id: z.number().int().positive().optional(),
      workflow_state_name: z.string().min(1).optional(),
      workflow_name: z.string().min(1).optional(),
      confirm: z.string().optional().describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({
    story_id,
    workflow_state_id,
    workflow_state_name,
    workflow_name,
    confirm,
    dry_run,
  }) => {
    try {
      if (!workflow_state_id && !workflow_state_name) {
        throw new Error(
          "Provide either workflow_state_id or workflow_state_name.",
        );
      }

      let targetWorkflowStateId = workflow_state_id;

      if (!targetWorkflowStateId && workflow_state_name) {
        const workflows = await shortcutRequest<Workflow[]>("/workflows");
        const normalizedStateName = workflow_state_name.trim().toLowerCase();
        const normalizedWorkflowName = workflow_name?.trim().toLowerCase();

        const matches = workflows
          .filter((workflow) =>
            normalizedWorkflowName
              ? workflow.name.toLowerCase() === normalizedWorkflowName
              : true,
          )
          .flatMap((workflow) =>
            workflow.states
              .filter(
                (state) => state.name.trim().toLowerCase() === normalizedStateName,
              )
              .map((state) => ({
                stateId: state.id,
                stateName: state.name,
                workflowName: workflow.name,
              })),
          );

        if (matches.length === 0) {
          throw new Error(
            `No workflow state found for '${workflow_state_name}'` +
              (workflow_name ? ` in workflow '${workflow_name}'.` : "."),
          );
        }

        if (matches.length > 1) {
          throw new Error(
            "Multiple states matched. Provide workflow_name to disambiguate.",
          );
        }

        targetWorkflowStateId = matches[0].stateId;
      }

      return await runMutationWithGuard({
        action: "transition story state",
        confirm,
        dry_run,
        method: "PUT",
        path: `/stories/${story_id}`,
        body: {
          workflow_state_id: targetWorkflowStateId,
        },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "list_story_comments",
  {
    title: "List Story Comments",
    description: "List comments for a Shortcut story.",
    inputSchema: {
      story_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("list_story_comments", dry_run);
      const result = await shortcutRequest<unknown>(`/stories/${story_id}/comments`);
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "create_story_comment",
  {
    title: "Create Story Comment",
    description: "Create a comment on a Shortcut story.",
    inputSchema: {
      story_id: z.number().int().positive(),
      text: z.string().min(1),
      author_id: z.string().optional(),
      confirm: z.string().optional().describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, text, author_id, confirm, dry_run }) => {
    try {
      return await runMutationWithGuard({
        action: "create story comment",
        confirm,
        dry_run,
        method: "POST",
        path: `/stories/${story_id}/comments`,
        body: {
          text,
          author_id,
        },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "list_workflows",
  {
    title: "List Shortcut Workflows",
    description: "List all workflows in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_workflows", dry_run);
      const result = await shortcutRequest<unknown>("/workflows");
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "list_epics",
  {
    title: "List Shortcut Epics",
    description: "List epics in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_epics", dry_run);
      const result = await shortcutRequest<unknown>("/epics");
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "get_epic",
  {
    title: "Get Shortcut Epic",
    description: "Get a Shortcut epic by numeric epic ID.",
    inputSchema: {
      epic_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ epic_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("get_epic", dry_run);
      const result = await shortcutRequest<unknown>(`/epics/${epic_id}`);
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "create_epic",
  {
    title: "Create Shortcut Epic",
    description: "Create a new epic in Shortcut.",
    inputSchema: {
      name: z.string().min(1),
      description: z.string().optional(),
      owner_ids: z.array(z.string()).optional(),
      requested_by_id: z.string().optional(),
      group_id: z.string().optional(),
      label_ids: z.array(z.number().int().positive()).optional(),
      confirm: z.string().optional().describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ confirm, dry_run, ...input }) => {
    try {
      return await runMutationWithGuard({
        action: "create epic",
        confirm,
        dry_run,
        method: "POST",
        path: "/epics",
        body: input,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "update_epic",
  {
    title: "Update Shortcut Epic",
    description: "Update fields on an existing Shortcut epic.",
    inputSchema: {
      epic_id: z.number().int().positive(),
      name: z.string().min(1).optional(),
      description: z.string().optional(),
      owner_ids: z.array(z.string()).optional(),
      archived: z.boolean().optional(),
      label_ids: z.array(z.number().int().positive()).optional(),
      state: z.enum(["to do", "in progress", "done"]).optional(),
      confirm_archive: z.boolean().optional(),
      confirm: z.string().optional().describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ epic_id, confirm, dry_run, confirm_archive, ...updates }) => {
    try {
      requireArchiveConfirm("epic", updates.archived, confirm_archive);
      return await runMutationWithGuard({
        action: "update epic",
        confirm,
        dry_run,
        method: "PUT",
        path: `/epics/${epic_id}`,
        body: updates,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "list_projects",
  {
    title: "List Shortcut Projects",
    description: "List projects in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_projects", dry_run);
      const result = await shortcutRequest<unknown>("/projects");
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "list_members",
  {
    title: "List Shortcut Members",
    description: "List members in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_members", dry_run);
      type MemberProfile = {
        name: string;
        mention_name: string;
        email_address: string;
      };
      type Member = {
        id: string;
        role: string;
        disabled: boolean;
        state: string;
        group_ids: string[];
        profile: MemberProfile;
      };
      const members = await shortcutRequest<Member[]>("/members");
      const simplified = members.map((m) => ({
        id: m.id,
        name: m.profile.name,
        mention_name: m.profile.mention_name,
        email: m.profile.email_address,
        role: m.role,
        disabled: m.disabled,
        state: m.state,
        group_ids: m.group_ids,
      }));
      return ok(simplified);
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "list_milestones",
  {
    title: "List Shortcut Milestones",
    description: "List milestones in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_milestones", dry_run);
      const result = await shortcutRequest<unknown>("/milestones");
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "create_milestone",
  {
    title: "Create Shortcut Milestone",
    description: "Create a new milestone in Shortcut.",
    inputSchema: {
      name: z.string().min(1),
      description: z.string().optional(),
      categories: z.array(z.string()).optional(),
      state: z.enum(["in progress", "done"]).optional(),
      completed_at_override: z.string().optional(),
      confirm: z.string().optional().describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ confirm, dry_run, ...input }) => {
    try {
      return await runMutationWithGuard({
        action: "create milestone",
        confirm,
        dry_run,
        method: "POST",
        path: "/milestones",
        body: input,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "update_milestone",
  {
    title: "Update Shortcut Milestone",
    description: "Update fields on an existing Shortcut milestone.",
    inputSchema: {
      milestone_id: z.number().int().positive(),
      name: z.string().min(1).optional(),
      description: z.string().optional(),
      categories: z.array(z.string()).optional(),
      state: z.enum(["in progress", "done"]).optional(),
      completed_at_override: z.string().optional(),
      archived: z.boolean().optional(),
      confirm_archive: z.boolean().optional(),
      confirm: z.string().optional().describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ milestone_id, confirm, dry_run, confirm_archive, ...updates }) => {
    try {
      requireArchiveConfirm("milestone", updates.archived, confirm_archive);
      return await runMutationWithGuard({
        action: "update milestone",
        confirm,
        dry_run,
        method: "PUT",
        path: `/milestones/${milestone_id}`,
        body: updates,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Delete Story ---
server.registerTool(
  "delete_story",
  {
    title: "Delete Shortcut Story",
    description:
      "Permanently delete a Shortcut story by ID. This is IRREVERSIBLE. Requires both confirm='CONFIRM_WRITE' and confirm_delete=true.",
    inputSchema: {
      story_id: z.number().int().positive(),
      confirm_delete: z
        .boolean()
        .optional()
        .describe("Must be true to confirm permanent deletion"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, confirm_delete, confirm, dry_run }) => {
    try {
      if (!dry_run && !confirm_delete) {
        throw new Error(
          `Refusing to delete story ${story_id}. This is PERMANENT and IRREVERSIBLE. Re-run with confirm_delete=true and confirm="CONFIRM_WRITE" to proceed.`,
        );
      }
      return await runMutationWithGuard({
        action: "delete story",
        confirm,
        dry_run,
        method: "DELETE",
        path: `/stories/${story_id}`,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Delete Epic ---
server.registerTool(
  "delete_epic",
  {
    title: "Delete Shortcut Epic",
    description:
      "Permanently delete a Shortcut epic by ID. This is IRREVERSIBLE. Requires both confirm='CONFIRM_WRITE' and confirm_delete=true.",
    inputSchema: {
      epic_id: z.number().int().positive(),
      confirm_delete: z
        .boolean()
        .optional()
        .describe("Must be true to confirm permanent deletion"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ epic_id, confirm_delete, confirm, dry_run }) => {
    try {
      if (!dry_run && !confirm_delete) {
        throw new Error(
          `Refusing to delete epic ${epic_id}. This is PERMANENT and IRREVERSIBLE. Re-run with confirm_delete=true and confirm="CONFIRM_WRITE" to proceed.`,
        );
      }
      return await runMutationWithGuard({
        action: "delete epic",
        confirm,
        dry_run,
        method: "DELETE",
        path: `/epics/${epic_id}`,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Labels ---
server.registerTool(
  "list_labels",
  {
    title: "List Shortcut Labels",
    description: "List all labels in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_labels", dry_run);
      const result = await shortcutRequest<unknown>("/labels");
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Iterations ---
server.registerTool(
  "list_iterations",
  {
    title: "List Shortcut Iterations",
    description: "List iterations (sprints) in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_iterations", dry_run);
      const result = await shortcutRequest<unknown>("/iterations");
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Groups/Teams ---
server.registerTool(
  "list_groups",
  {
    title: "List Shortcut Groups",
    description: "List teams/groups in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_groups", dry_run);
      const result = await shortcutRequest<unknown>("/groups");
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Custom Fields ---
server.registerTool(
  "list_custom_fields",
  {
    title: "List Shortcut Custom Fields",
    description:
      "List all custom fields (e.g. Priority) and their possible values in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_custom_fields", dry_run);
      const result = await shortcutRequest<unknown>("/custom-fields");
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Story Tasks (Checklists) ---
server.registerTool(
  "list_story_tasks",
  {
    title: "List Story Tasks",
    description: "List checklist tasks on a Shortcut story.",
    inputSchema: {
      story_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("list_story_tasks", dry_run);
      const result = await shortcutRequest<unknown>(
        `/stories/${story_id}/tasks`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Create Story Task ---
server.registerTool(
  "create_story_task",
  {
    title: "Create Story Task",
    description: "Add a checklist task to a Shortcut story.",
    inputSchema: {
      story_id: z.number().int().positive(),
      description: z.string().min(1),
      complete: z.boolean().optional(),
      owner_ids: z.array(z.string()).optional(),
      confirm: z.string().optional().describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, confirm, dry_run, ...input }) => {
    try {
      return await runMutationWithGuard({
        action: "create story task",
        confirm,
        dry_run,
        method: "POST",
        path: `/stories/${story_id}/tasks`,
        body: input,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Update Story Task ---
server.registerTool(
  "update_story_task",
  {
    title: "Update Story Task",
    description: "Update a checklist task on a Shortcut story (e.g. mark complete).",
    inputSchema: {
      story_id: z.number().int().positive(),
      task_id: z.number().int().positive(),
      description: z.string().min(1).optional(),
      complete: z.boolean().optional(),
      owner_ids: z.array(z.string()).optional(),
      confirm: z.string().optional().describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, task_id, confirm, dry_run, ...updates }) => {
    try {
      return await runMutationWithGuard({
        action: "update story task",
        confirm,
        dry_run,
        method: "PUT",
        path: `/stories/${story_id}/tasks/${task_id}`,
        body: updates,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Create Story Link ---
server.registerTool(
  "create_story_link",
  {
    title: "Create Story Link",
    description:
      "Link two stories together (e.g. blocks, is blocked by, relates to, duplicates).",
    inputSchema: {
      subject_id: z.number().int().positive().describe("The story that is the subject"),
      object_id: z.number().int().positive().describe("The story that is the object"),
      verb: z
        .enum(["blocks", "duplicates", "relates to"])
        .describe("Relationship: subject 'blocks' object, subject 'duplicates' object, etc."),
      confirm: z.string().optional().describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ confirm, dry_run, ...input }) => {
    try {
      return await runMutationWithGuard({
        action: "create story link",
        confirm,
        dry_run,
        method: "POST",
        path: "/story-links",
        body: input,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Archive Story ---
server.registerTool(
  "archive_story",
  {
    title: "Archive Shortcut Story",
    description:
      "Archive a Shortcut story. Requires confirm_archive=true and confirm='CONFIRM_WRITE'.",
    inputSchema: {
      story_id: z.number().int().positive(),
      confirm_archive: z
        .boolean()
        .optional()
        .describe("Must be true to confirm archiving"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, confirm_archive, confirm, dry_run }) => {
    try {
      requireArchiveConfirm("story", true, confirm_archive);
      return await runMutationWithGuard({
        action: "archive story",
        confirm,
        dry_run,
        method: "PUT",
        path: `/stories/${story_id}`,
        body: { archived: true },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Add Label to Story ---
server.registerTool(
  "add_story_label",
  {
    title: "Add Label to Story",
    description: "Add a label to a Shortcut story by providing the full set of label IDs.",
    inputSchema: {
      story_id: z.number().int().positive(),
      label_ids: z.array(z.number().int().positive()).describe("Full list of label IDs for the story"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, label_ids, confirm, dry_run }) => {
    try {
      return await runMutationWithGuard({
        action: "add label to story",
        confirm,
        dry_run,
        method: "PUT",
        path: `/stories/${story_id}`,
        body: { labels: label_ids.map((id) => ({ id })) },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Remove Label from Story ---
server.registerTool(
  "remove_story_label",
  {
    title: "Remove Label from Story",
    description:
      "Remove a label from a Shortcut story. Provide the remaining label IDs after removal. Requires confirm='CONFIRM_WRITE'.",
    inputSchema: {
      story_id: z.number().int().positive(),
      label_ids: z
        .array(z.number().int().positive())
        .describe("Remaining label IDs after removing the unwanted label"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, label_ids, confirm, dry_run }) => {
    try {
      return await runMutationWithGuard({
        action: "remove label from story",
        confirm,
        dry_run,
        method: "PUT",
        path: `/stories/${story_id}`,
        body: { labels: label_ids.map((id) => ({ id })) },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Story External Links ---
server.registerTool(
  "list_story_external_links",
  {
    title: "List Story External Links",
    description: "List external links attached to a Shortcut story.",
    inputSchema: {
      story_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("list_story_external_links", dry_run);
      const story = await shortcutRequest<{ external_links: unknown[] }>(
        `/stories/${story_id}`,
      );
      return ok(story.external_links ?? []);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Epic Stories ---
server.registerTool(
  "list_epic_stories",
  {
    title: "List Epic Stories",
    description: "List all stories belonging to a Shortcut epic.",
    inputSchema: {
      epic_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ epic_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("list_epic_stories", dry_run);
      const result = await shortcutRequest<unknown>(
        `/epics/${epic_id}/stories`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Archive Epic ---
server.registerTool(
  "archive_epic",
  {
    title: "Archive Shortcut Epic",
    description:
      "Archive a Shortcut epic. Requires confirm_archive=true and confirm='CONFIRM_WRITE'.",
    inputSchema: {
      epic_id: z.number().int().positive(),
      confirm_archive: z
        .boolean()
        .optional()
        .describe("Must be true to confirm archiving"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ epic_id, confirm_archive, confirm, dry_run }) => {
    try {
      requireArchiveConfirm("epic", true, confirm_archive);
      return await runMutationWithGuard({
        action: "archive epic",
        confirm,
        dry_run,
        method: "PUT",
        path: `/epics/${epic_id}`,
        body: { archived: true },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Add Label to Epic ---
server.registerTool(
  "add_epic_label",
  {
    title: "Add Label to Epic",
    description: "Add a label to a Shortcut epic by providing the full set of label IDs.",
    inputSchema: {
      epic_id: z.number().int().positive(),
      label_ids: z.array(z.number().int().positive()).describe("Full list of label IDs for the epic"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ epic_id, label_ids, confirm, dry_run }) => {
    try {
      return await runMutationWithGuard({
        action: "add label to epic",
        confirm,
        dry_run,
        method: "PUT",
        path: `/epics/${epic_id}`,
        body: { labels: label_ids.map((id) => ({ id })) },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Create Iteration ---
server.registerTool(
  "create_iteration",
  {
    title: "Create Shortcut Iteration",
    description: "Create a new iteration (sprint) in Shortcut.",
    inputSchema: {
      name: z.string().min(1),
      start_date: z.string().describe("ISO 8601 date, e.g. 2026-03-10"),
      end_date: z.string().describe("ISO 8601 date, e.g. 2026-03-24"),
      description: z.string().optional(),
      group_ids: z.array(z.string()).optional(),
      follower_ids: z.array(z.string()).optional(),
      label_ids: z.array(z.number().int().positive()).optional(),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ confirm, dry_run, ...input }) => {
    try {
      return await runMutationWithGuard({
        action: "create iteration",
        confirm,
        dry_run,
        method: "POST",
        path: "/iterations",
        body: input,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Update Iteration ---
server.registerTool(
  "update_iteration",
  {
    title: "Update Shortcut Iteration",
    description: "Update fields on an existing Shortcut iteration.",
    inputSchema: {
      iteration_id: z.number().int().positive(),
      name: z.string().min(1).optional(),
      start_date: z.string().optional(),
      end_date: z.string().optional(),
      description: z.string().optional(),
      group_ids: z.array(z.string()).optional(),
      follower_ids: z.array(z.string()).optional(),
      label_ids: z.array(z.number().int().positive()).optional(),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ iteration_id, confirm, dry_run, ...updates }) => {
    try {
      return await runMutationWithGuard({
        action: "update iteration",
        confirm,
        dry_run,
        method: "PUT",
        path: `/iterations/${iteration_id}`,
        body: updates,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Get Iteration Stories ---
server.registerTool(
  "get_iteration_stories",
  {
    title: "Get Iteration Stories",
    description: "List all stories in a Shortcut iteration.",
    inputSchema: {
      iteration_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ iteration_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("get_iteration_stories", dry_run);
      const result = await shortcutRequest<unknown>(
        `/iterations/${iteration_id}/stories`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Create Label ---
server.registerTool(
  "create_label",
  {
    title: "Create Shortcut Label",
    description: "Create a new label in Shortcut.",
    inputSchema: {
      name: z.string().min(1),
      color: z.string().optional().describe("Hex color, e.g. #FF0000"),
      description: z.string().optional(),
      external_id: z.string().optional(),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ confirm, dry_run, ...input }) => {
    try {
      return await runMutationWithGuard({
        action: "create label",
        confirm,
        dry_run,
        method: "POST",
        path: "/labels",
        body: input,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Update Label ---
server.registerTool(
  "update_label",
  {
    title: "Update Shortcut Label",
    description: "Update a label in Shortcut.",
    inputSchema: {
      label_id: z.number().int().positive(),
      name: z.string().min(1).optional(),
      color: z.string().optional(),
      description: z.string().optional(),
      archived: z.boolean().optional(),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ label_id, confirm, dry_run, ...updates }) => {
    try {
      return await runMutationWithGuard({
        action: "update label",
        confirm,
        dry_run,
        method: "PUT",
        path: `/labels/${label_id}`,
        body: updates,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Delete Label ---
server.registerTool(
  "delete_label",
  {
    title: "Delete Shortcut Label",
    description:
      "Permanently delete a Shortcut label. IRREVERSIBLE. Requires confirm_delete=true and confirm='CONFIRM_WRITE'.",
    inputSchema: {
      label_id: z.number().int().positive(),
      confirm_delete: z
        .boolean()
        .optional()
        .describe("Must be true to confirm permanent deletion"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ label_id, confirm_delete, confirm, dry_run }) => {
    try {
      if (!dry_run && !confirm_delete) {
        throw new Error(
          `Refusing to delete label ${label_id}. This is PERMANENT and IRREVERSIBLE. Re-run with confirm_delete=true and confirm="CONFIRM_WRITE" to proceed.`,
        );
      }
      return await runMutationWithGuard({
        action: "delete label",
        confirm,
        dry_run,
        method: "DELETE",
        path: `/labels/${label_id}`,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Update Story Comment ---
server.registerTool(
  "update_story_comment",
  {
    title: "Update Story Comment",
    description: "Update the text of a comment on a Shortcut story.",
    inputSchema: {
      story_id: z.number().int().positive(),
      comment_id: z.number().int().positive(),
      text: z.string().min(1),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, comment_id, text, confirm, dry_run }) => {
    try {
      return await runMutationWithGuard({
        action: "update story comment",
        confirm,
        dry_run,
        method: "PUT",
        path: `/stories/${story_id}/comments/${comment_id}`,
        body: { text },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Delete Story Comment ---
server.registerTool(
  "delete_story_comment",
  {
    title: "Delete Story Comment",
    description:
      "Permanently delete a comment on a Shortcut story. IRREVERSIBLE. Requires confirm_delete=true and confirm='CONFIRM_WRITE'.",
    inputSchema: {
      story_id: z.number().int().positive(),
      comment_id: z.number().int().positive(),
      confirm_delete: z
        .boolean()
        .optional()
        .describe("Must be true to confirm permanent deletion"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, comment_id, confirm_delete, confirm, dry_run }) => {
    try {
      if (!dry_run && !confirm_delete) {
        throw new Error(
          `Refusing to delete comment ${comment_id}. This is PERMANENT and IRREVERSIBLE. Re-run with confirm_delete=true and confirm="CONFIRM_WRITE" to proceed.`,
        );
      }
      return await runMutationWithGuard({
        action: "delete story comment",
        confirm,
        dry_run,
        method: "DELETE",
        path: `/stories/${story_id}/comments/${comment_id}`,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Create Project ---
server.registerTool(
  "create_project",
  {
    title: "Create Shortcut Project",
    description: "Create a new project in Shortcut.",
    inputSchema: {
      name: z.string().min(1),
      description: z.string().optional(),
      team_id: z.number().int().positive().optional(),
      color: z.string().optional().describe("Hex color, e.g. #FF0000"),
      abbreviation: z.string().optional(),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ confirm, dry_run, ...input }) => {
    try {
      return await runMutationWithGuard({
        action: "create project",
        confirm,
        dry_run,
        method: "POST",
        path: "/projects",
        body: input,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Update Project ---
server.registerTool(
  "update_project",
  {
    title: "Update Shortcut Project",
    description: "Update fields on an existing Shortcut project.",
    inputSchema: {
      project_id: z.number().int().positive(),
      name: z.string().min(1).optional(),
      description: z.string().optional(),
      color: z.string().optional(),
      abbreviation: z.string().optional(),
      archived: z.boolean().optional(),
      confirm_archive: z.boolean().optional(),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ project_id, confirm, dry_run, confirm_archive, ...updates }) => {
    try {
      requireArchiveConfirm("project", updates.archived, confirm_archive);
      return await runMutationWithGuard({
        action: "update project",
        confirm,
        dry_run,
        method: "PUT",
        path: `/projects/${project_id}`,
        body: updates,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Delete Project ---
server.registerTool(
  "delete_project",
  {
    title: "Delete Shortcut Project",
    description:
      "Permanently delete a Shortcut project. IRREVERSIBLE. Requires confirm_delete=true and confirm='CONFIRM_WRITE'.",
    inputSchema: {
      project_id: z.number().int().positive(),
      confirm_delete: z
        .boolean()
        .optional()
        .describe("Must be true to confirm permanent deletion"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ project_id, confirm_delete, confirm, dry_run }) => {
    try {
      if (!dry_run && !confirm_delete) {
        throw new Error(
          `Refusing to delete project ${project_id}. This is PERMANENT and IRREVERSIBLE. Re-run with confirm_delete=true and confirm="CONFIRM_WRITE" to proceed.`,
        );
      }
      return await runMutationWithGuard({
        action: "delete project",
        confirm,
        dry_run,
        method: "DELETE",
        path: `/projects/${project_id}`,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Linked Files ---
server.registerTool(
  "list_linked_files",
  {
    title: "List Linked Files",
    description: "List all linked files in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_linked_files", dry_run);
      const result = await shortcutRequest<unknown>("/linked-files");
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Create Linked File ---
server.registerTool(
  "create_linked_file",
  {
    title: "Create Linked File",
    description: "Create a linked file reference in Shortcut (e.g. Google Doc, Figma link).",
    inputSchema: {
      name: z.string().min(1),
      url: z.string().min(1).describe("URL of the external file"),
      type: z
        .enum(["google", "url", "dropbox", "box", "onedrive"])
        .describe("Type of linked file"),
      description: z.string().optional(),
      story_id: z.number().int().positive().optional().describe("Story to attach the linked file to"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ confirm, dry_run, story_id, ...input }) => {
    try {
      const body: Record<string, unknown> = { ...input };
      if (story_id) {
        body.story_ids = [story_id];
      }
      return await runMutationWithGuard({
        action: "create linked file",
        confirm,
        dry_run,
        method: "POST",
        path: "/linked-files",
        body,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Bulk Update Stories ---
server.registerTool(
  "bulk_update_stories",
  {
    title: "Bulk Update Stories",
    description:
      "Update multiple stories at once. Provide story IDs and the fields to change on all of them.",
    inputSchema: {
      story_ids: z.array(z.number().int().positive()).min(1).describe("List of story IDs to update"),
      owner_ids_add: z.array(z.string()).optional().describe("Owner UUIDs to add"),
      owner_ids_remove: z.array(z.string()).optional().describe("Owner UUIDs to remove"),
      follower_ids_add: z.array(z.string()).optional().describe("Follower UUIDs to add"),
      label_ids_add: z.array(z.number().int().positive()).optional().describe("Label IDs to add"),
      label_ids_remove: z.array(z.number().int().positive()).optional().describe("Label IDs to remove"),
      project_id: z.number().int().positive().optional(),
      epic_id: z.number().int().positive().optional(),
      iteration_id: z.number().int().positive().optional(),
      workflow_state_id: z.number().int().positive().optional(),
      estimate: z.number().int().nonnegative().optional(),
      story_type: z.enum(["feature", "bug", "chore"]).optional(),
      archived: z.boolean().optional(),
      confirm_archive: z.boolean().optional(),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ confirm, dry_run, confirm_archive, ...input }) => {
    try {
      requireArchiveConfirm("stories", input.archived, confirm_archive);
      return await runMutationWithGuard({
        action: `bulk update ${input.story_ids.length} stories`,
        confirm,
        dry_run,
        method: "PUT",
        path: "/stories/bulk",
        body: input,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Bulk Move Stories ---
server.registerTool(
  "bulk_move_stories",
  {
    title: "Bulk Move Stories",
    description:
      "Move multiple stories to a different project and/or workflow state.",
    inputSchema: {
      story_ids: z.array(z.number().int().positive()).min(1).describe("List of story IDs to move"),
      project_id: z.number().int().positive().optional().describe("Target project ID"),
      workflow_state_id: z.number().int().positive().optional().describe("Target workflow state ID"),
      epic_id: z.number().int().positive().optional().describe("Target epic ID"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_ids, confirm, dry_run, ...targets }) => {
    try {
      return await runMutationWithGuard({
        action: `bulk move ${story_ids.length} stories`,
        confirm,
        dry_run,
        method: "PUT",
        path: "/stories/bulk",
        body: { story_ids, ...targets },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Delete Story Link ---
server.registerTool(
  "delete_story_link",
  {
    title: "Delete Story Link",
    description:
      "Delete a link between two stories. IRREVERSIBLE. Requires confirm_delete=true and confirm='CONFIRM_WRITE'.",
    inputSchema: {
      story_link_id: z.number().int().positive(),
      confirm_delete: z
        .boolean()
        .optional()
        .describe("Must be true to confirm permanent deletion"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_link_id, confirm_delete, confirm, dry_run }) => {
    try {
      if (!dry_run && !confirm_delete) {
        throw new Error(
          `Refusing to delete story link ${story_link_id}. This is PERMANENT and IRREVERSIBLE. Re-run with confirm_delete=true and confirm="CONFIRM_WRITE" to proceed.`,
        );
      }
      return await runMutationWithGuard({
        action: "delete story link",
        confirm,
        dry_run,
        method: "DELETE",
        path: `/story-links/${story_link_id}`,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Delete Story Task ---
server.registerTool(
  "delete_story_task",
  {
    title: "Delete Story Task",
    description:
      "Delete a checklist task from a Shortcut story. IRREVERSIBLE. Requires confirm_delete=true and confirm='CONFIRM_WRITE'.",
    inputSchema: {
      story_id: z.number().int().positive(),
      task_id: z.number().int().positive(),
      confirm_delete: z
        .boolean()
        .optional()
        .describe("Must be true to confirm permanent deletion"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, task_id, confirm_delete, confirm, dry_run }) => {
    try {
      if (!dry_run && !confirm_delete) {
        throw new Error(
          `Refusing to delete task ${task_id}. This is PERMANENT and IRREVERSIBLE. Re-run with confirm_delete=true and confirm="CONFIRM_WRITE" to proceed.`,
        );
      }
      return await runMutationWithGuard({
        action: "delete story task",
        confirm,
        dry_run,
        method: "DELETE",
        path: `/stories/${story_id}/tasks/${task_id}`,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Get Story History ---
server.registerTool(
  "get_story_history",
  {
    title: "Get Story History",
    description: "Get the change history of a Shortcut story.",
    inputSchema: {
      story_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("get_story_history", dry_run);
      const result = await shortcutRequest<unknown>(
        `/stories/${story_id}/history`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Story Branches ---
server.registerTool(
  "list_story_branches",
  {
    title: "List Story Branches",
    description: "List Git branches associated with a Shortcut story.",
    inputSchema: {
      story_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("list_story_branches", dry_run);
      const story = await shortcutRequest<{ branches: unknown[] }>(
        `/stories/${story_id}`,
      );
      return ok(story.branches ?? []);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Story Commits ---
server.registerTool(
  "list_story_commits",
  {
    title: "List Story Commits",
    description: "List Git commits associated with a Shortcut story.",
    inputSchema: {
      story_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("list_story_commits", dry_run);
      const story = await shortcutRequest<{ commits: unknown[] }>(
        `/stories/${story_id}`,
      );
      return ok(story.commits ?? []);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Story Pull Requests ---
server.registerTool(
  "list_story_pull_requests",
  {
    title: "List Story Pull Requests",
    description: "List pull requests associated with a Shortcut story.",
    inputSchema: {
      story_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("list_story_pull_requests", dry_run);
      const story = await shortcutRequest<{ pull_requests: unknown[] }>(
        `/stories/${story_id}`,
      );
      return ok(story.pull_requests ?? []);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Epic Comments ---
server.registerTool(
  "list_epic_comments",
  {
    title: "List Epic Comments",
    description: "List comments on a Shortcut epic.",
    inputSchema: {
      epic_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ epic_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("list_epic_comments", dry_run);
      const result = await shortcutRequest<unknown>(
        `/epics/${epic_id}/comments`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Create Epic Comment ---
server.registerTool(
  "create_epic_comment",
  {
    title: "Create Epic Comment",
    description: "Create a comment on a Shortcut epic.",
    inputSchema: {
      epic_id: z.number().int().positive(),
      text: z.string().min(1),
      author_id: z.string().optional(),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ epic_id, text, author_id, confirm, dry_run }) => {
    try {
      return await runMutationWithGuard({
        action: "create epic comment",
        confirm,
        dry_run,
        method: "POST",
        path: `/epics/${epic_id}/comments`,
        body: { text, author_id },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Get Project ---
server.registerTool(
  "get_project",
  {
    title: "Get Shortcut Project",
    description: "Get a Shortcut project by numeric project ID.",
    inputSchema: {
      project_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ project_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("get_project", dry_run);
      const result = await shortcutRequest<unknown>(
        `/projects/${project_id}`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Get Iteration ---
server.registerTool(
  "get_iteration",
  {
    title: "Get Shortcut Iteration",
    description: "Get a Shortcut iteration by numeric iteration ID.",
    inputSchema: {
      iteration_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ iteration_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("get_iteration", dry_run);
      const result = await shortcutRequest<unknown>(
        `/iterations/${iteration_id}`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Get Label ---
server.registerTool(
  "get_label",
  {
    title: "Get Shortcut Label",
    description: "Get a Shortcut label by numeric label ID.",
    inputSchema: {
      label_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ label_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("get_label", dry_run);
      const result = await shortcutRequest<unknown>(`/labels/${label_id}`);
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Get Member ---
server.registerTool(
  "get_member",
  {
    title: "Get Shortcut Member",
    description: "Get a Shortcut member by UUID.",
    inputSchema: {
      member_id: z.string().min(1),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ member_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("get_member", dry_run);
      const result = await shortcutRequest<unknown>(
        `/members/${member_id}`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Get Group ---
server.registerTool(
  "get_group",
  {
    title: "Get Shortcut Group",
    description: "Get a Shortcut team/group by UUID.",
    inputSchema: {
      group_id: z.string().min(1),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ group_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("get_group", dry_run);
      const result = await shortcutRequest<unknown>(
        `/groups/${group_id}`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Delete Milestone ---
server.registerTool(
  "delete_milestone",
  {
    title: "Delete Shortcut Milestone",
    description:
      "Permanently delete a Shortcut milestone. IRREVERSIBLE. Requires confirm_delete=true and confirm='CONFIRM_WRITE'.",
    inputSchema: {
      milestone_id: z.number().int().positive(),
      confirm_delete: z
        .boolean()
        .optional()
        .describe("Must be true to confirm permanent deletion"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ milestone_id, confirm_delete, confirm, dry_run }) => {
    try {
      if (!dry_run && !confirm_delete) {
        throw new Error(
          `Refusing to delete milestone ${milestone_id}. This is PERMANENT and IRREVERSIBLE. Re-run with confirm_delete=true and confirm="CONFIRM_WRITE" to proceed.`,
        );
      }
      return await runMutationWithGuard({
        action: "delete milestone",
        confirm,
        dry_run,
        method: "DELETE",
        path: `/milestones/${milestone_id}`,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Delete Iteration ---
server.registerTool(
  "delete_iteration",
  {
    title: "Delete Shortcut Iteration",
    description:
      "Permanently delete a Shortcut iteration. IRREVERSIBLE. Requires confirm_delete=true and confirm='CONFIRM_WRITE'.",
    inputSchema: {
      iteration_id: z.number().int().positive(),
      confirm_delete: z
        .boolean()
        .optional()
        .describe("Must be true to confirm permanent deletion"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ iteration_id, confirm_delete, confirm, dry_run }) => {
    try {
      if (!dry_run && !confirm_delete) {
        throw new Error(
          `Refusing to delete iteration ${iteration_id}. This is PERMANENT and IRREVERSIBLE. Re-run with confirm_delete=true and confirm="CONFIRM_WRITE" to proceed.`,
        );
      }
      return await runMutationWithGuard({
        action: "delete iteration",
        confirm,
        dry_run,
        method: "DELETE",
        path: `/iterations/${iteration_id}`,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Get Linked File ---
server.registerTool(
  "get_linked_file",
  {
    title: "Get Linked File",
    description: "Get a linked file by numeric ID.",
    inputSchema: {
      linked_file_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ linked_file_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("get_linked_file", dry_run);
      const result = await shortcutRequest<unknown>(
        `/linked-files/${linked_file_id}`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Update Linked File ---
server.registerTool(
  "update_linked_file",
  {
    title: "Update Linked File",
    description: "Update a linked file in Shortcut.",
    inputSchema: {
      linked_file_id: z.number().int().positive(),
      name: z.string().min(1).optional(),
      url: z.string().optional(),
      type: z.enum(["google", "url", "dropbox", "box", "onedrive"]).optional(),
      description: z.string().optional(),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ linked_file_id, confirm, dry_run, ...updates }) => {
    try {
      return await runMutationWithGuard({
        action: "update linked file",
        confirm,
        dry_run,
        method: "PUT",
        path: `/linked-files/${linked_file_id}`,
        body: updates,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Delete Linked File ---
server.registerTool(
  "delete_linked_file",
  {
    title: "Delete Linked File",
    description:
      "Permanently delete a linked file. IRREVERSIBLE. Requires confirm_delete=true and confirm='CONFIRM_WRITE'.",
    inputSchema: {
      linked_file_id: z.number().int().positive(),
      confirm_delete: z
        .boolean()
        .optional()
        .describe("Must be true to confirm permanent deletion"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ linked_file_id, confirm_delete, confirm, dry_run }) => {
    try {
      if (!dry_run && !confirm_delete) {
        throw new Error(
          `Refusing to delete linked file ${linked_file_id}. This is PERMANENT and IRREVERSIBLE. Re-run with confirm_delete=true and confirm="CONFIRM_WRITE" to proceed.`,
        );
      }
      return await runMutationWithGuard({
        action: "delete linked file",
        confirm,
        dry_run,
        method: "DELETE",
        path: `/linked-files/${linked_file_id}`,
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Search Epics ---
server.registerTool(
  "search_epics",
  {
    title: "Search Shortcut Epics",
    description: "Search Shortcut epics with query syntax.",
    inputSchema: {
      query: z.string().min(1).describe("Shortcut search query"),
      page_size: z.number().int().min(1).max(25).optional(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ query, page_size, dry_run }) => {
    try {
      rejectDryRunForReadTool("search_epics", dry_run);
      const params = new URLSearchParams({ query });
      if (page_size) params.set("page_size", String(page_size));
      const result = await shortcutRequest<unknown>(
        `/search/epics?${params.toString()}`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Entity Templates ---
server.registerTool(
  "list_entity_templates",
  {
    title: "List Entity Templates",
    description: "List all story/epic templates in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_entity_templates", dry_run);
      const result = await shortcutRequest<unknown>("/entity-templates");
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Repositories ---
server.registerTool(
  "list_repositories",
  {
    title: "List Repositories",
    description: "List all linked Git repositories in your Shortcut workspace.",
    inputSchema: {
      dry_run: z.boolean().optional(),
    },
  },
  async ({ dry_run }) => {
    try {
      rejectDryRunForReadTool("list_repositories", dry_run);
      const result = await shortcutRequest<unknown>("/repositories");
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Bulk Delete Stories ---
server.registerTool(
  "bulk_delete_stories",
  {
    title: "Bulk Delete Stories",
    description:
      "Permanently delete multiple stories at once. IRREVERSIBLE. Requires confirm_delete=true and confirm='CONFIRM_WRITE'.",
    inputSchema: {
      story_ids: z
        .array(z.number().int().positive())
        .min(1)
        .describe("List of story IDs to delete"),
      confirm_delete: z
        .boolean()
        .optional()
        .describe("Must be true to confirm permanent deletion"),
      confirm: z
        .string()
        .optional()
        .describe("Must be CONFIRM_WRITE to execute"),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ story_ids, confirm_delete, confirm, dry_run }) => {
    try {
      if (!dry_run && !confirm_delete) {
        throw new Error(
          `Refusing to delete ${story_ids.length} stories. This is PERMANENT and IRREVERSIBLE. Re-run with confirm_delete=true and confirm="CONFIRM_WRITE" to proceed.`,
        );
      }
      return await runMutationWithGuard({
        action: `bulk delete ${story_ids.length} stories`,
        confirm,
        dry_run,
        method: "DELETE",
        path: "/stories/bulk",
        body: { story_ids },
      });
    } catch (error) {
      return fail(error);
    }
  },
);

// --- List Milestone Epics ---
server.registerTool(
  "list_milestone_epics",
  {
    title: "List Milestone Epics",
    description: "List all epics belonging to a Shortcut milestone.",
    inputSchema: {
      milestone_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ milestone_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("list_milestone_epics", dry_run);
      const result = await shortcutRequest<unknown>(
        `/milestones/${milestone_id}/epics`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

// --- Get Milestone ---
server.registerTool(
  "get_milestone",
  {
    title: "Get Shortcut Milestone",
    description: "Get a Shortcut milestone by numeric milestone ID.",
    inputSchema: {
      milestone_id: z.number().int().positive(),
      dry_run: z.boolean().optional(),
    },
  },
  async ({ milestone_id, dry_run }) => {
    try {
      rejectDryRunForReadTool("get_milestone", dry_run);
      const result = await shortcutRequest<unknown>(
        `/milestones/${milestone_id}`,
      );
      return ok(result);
    } catch (error) {
      return fail(error);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
