import {
  API_ERROR_CODES, hasRoleAtLeast, TOOL_NAMES,
  type Role, type ToolInfo, type ToolName,
} from '@agentflow/shared';
import { ApiError } from '../errors.js';
import type { AgentRecord, ToolSettingRepository } from '../repositories.js';
import { ToolsRegistry } from './registry.js';

/**
 * Organization tool policy on top of the registry:
 *  - every tool is enabled organization-wide by default; an org admin can
 *    disable any tool for the whole tenant (persisted in ToolSetting);
 *  - a tool reaches a model only when org-enabled AND attached to the
 *    agent AND configured on the server AND permitted for the caller's role.
 */
export class ToolsService {
  constructor(
    readonly registry: ToolsRegistry,
    private readonly settings: ToolSettingRepository,
  ) {}

  private async orgEnabledMap(organizationId: string): Promise<Map<string, boolean>> {
    const rows = await this.settings.listForOrganization(organizationId);
    return new Map(rows.map((r) => [r.toolName, r.enabled]));
  }

  async listForOrganization(organizationId: string): Promise<ToolInfo[]> {
    const enabled = await this.orgEnabledMap(organizationId);
    return this.registry.catalog().map((tool) => ({
      ...tool,
      orgEnabled: enabled.get(tool.name) ?? true,
    }));
  }

  async setOrgEnabled(
    organizationId: string, toolName: string, enabled: boolean,
    userId: string, role: Role,
  ): Promise<ToolInfo> {
    if (!hasRoleAtLeast(role, 'admin')) {
      throw ApiError.forbidden('Only an organization admin can enable or disable tools');
    }
    if (!(TOOL_NAMES as readonly string[]).includes(toolName)) {
      throw ApiError.notFound('Tool not found');
    }
    await this.settings.upsert(organizationId, toolName, enabled, userId);
    const tools = await this.listForOrganization(organizationId);
    return tools.find((t) => t.name === toolName)!;
  }

  /** Validate agent toolNames against the registry (create/update agent). */
  assertToolNamesValid(toolNames: string[]): string[] {
    const deduped = [...new Set(toolNames)];
    for (const name of deduped) {
      if (!(TOOL_NAMES as readonly string[]).includes(name)) {
        throw new ApiError(422, API_ERROR_CODES.VALIDATION_ERROR,
          `Unknown tool "${name}". Available: ${TOOL_NAMES.join(', ')}`);
      }
    }
    return deduped;
  }

  /**
   * Tools actually offered to the model for this run. Unconfigured tools
   * are excluded (and never faked); org-disabled or unattached tools are
   * excluded even if the model asks for them by name.
   */
  async resolveForAgent(
    organizationId: string, agent: AgentRecord, role: Role,
  ): Promise<ToolName[]> {
    const enabled = await this.orgEnabledMap(organizationId);
    const catalog = new Map(this.registry.catalog().map((t) => [t.name, t]));
    return (agent.toolNames ?? []).filter((name): name is ToolName => {
      const info = catalog.get(name as ToolName);
      if (!info) return false;
      if (!(enabled.get(name) ?? true)) return false;
      if (!info.configured) return false;
      if (!hasRoleAtLeast(role, info.minRole)) return false;
      return true;
    });
  }
}
