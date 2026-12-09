import { defineCheck } from 'orca/testing'

export default defineCheck({
  fresh: { results: { 'workspace.readContext': null, 'workspace.list': { workspaces: [], truncated: false } } },
})
