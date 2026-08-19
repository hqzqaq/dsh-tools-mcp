/**
 * Lightweight in-memory stores powering the todo_write, goal and plan_mode
 * tools. State is intentionally session-local (per MCP server process).
 */

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  content: string
  status: TodoStatus
}

export interface TodoSnapshot {
  todos: TodoItem[]
  counts: { pending: number; inProgress: number; completed: number }
}

export class TodoStore {
  private todos: TodoItem[] = []

  replace(todos: TodoItem[]): TodoSnapshot {
    this.todos = todos
    return this.snapshot()
  }

  snapshot(): TodoSnapshot {
    const counts = { pending: 0, inProgress: 0, completed: 0 }
    for (const t of this.todos) {
      if (t.status === 'pending') counts.pending += 1
      else if (t.status === 'in_progress') counts.inProgress += 1
      else counts.completed += 1
    }
    return { todos: this.todos.map(t => ({ ...t })), counts }
  }
}

export type GoalAction = 'edit' | 'pause' | 'resume' | 'complete' | 'blocked'

export interface Goal {
  id: string
  objective: string
  status: 'active' | 'paused' | 'completed' | 'blocked'
  revision: number
  maxGoalRounds?: number
  blockedReason?: string
  createdAt: number
  updatedAt: number
}

export class GoalStore {
  private goal: Goal | null = null
  private nextId = 1

  get(): Goal | null {
    return this.goal === null ? null : { ...this.goal }
  }

  create(objective: string, maxGoalRounds?: number): Goal {
    const now = Date.now()
    this.goal = {
      id: `goal-${this.nextId++}`,
      objective,
      status: 'active',
      revision: 1,
      ...maxGoalRounds === undefined ? {} : { maxGoalRounds },
      createdAt: now,
      updatedAt: now,
    }
    return this.get()!
  }

  update(
    goalId: string,
    revision: number,
    action: GoalAction,
    objective?: string,
    maxGoalRounds?: number,
    blockedReason?: string,
  ): Goal {
    if (this.goal === null || this.goal.id !== goalId) {
      throw new Error(`no active goal with id "${goalId}"`)
    }
    if (this.goal.revision !== revision) {
      throw new Error(`revision mismatch: expected ${this.goal.revision}, got ${revision}; call get_goal and retry`)
    }
    switch (action) {
      case 'edit': {
        if (objective === undefined) throw new Error('objective is required for action edit')
        this.goal.objective = objective
        if (maxGoalRounds !== undefined) this.goal.maxGoalRounds = maxGoalRounds
        break
      }
      case 'pause': this.goal.status = 'paused'; break
      case 'resume': this.goal.status = 'active'; break
      case 'complete': this.goal.status = 'completed'; break
      case 'blocked': {
        if (blockedReason === undefined) throw new Error('blocked_reason is required for action blocked')
        this.goal.status = 'blocked'
        this.goal.blockedReason = blockedReason
        break
      }
    }
    this.goal.revision += 1
    this.goal.updatedAt = Date.now()
    return this.get()!
  }
}

export class PlanState {
  private active = false

  isActive(): boolean {
    return this.active
  }

  enter(): boolean {
    const was = this.active
    this.active = true
    return was
  }

  exit(): boolean {
    const was = this.active
    this.active = false
    return was
  }
}
