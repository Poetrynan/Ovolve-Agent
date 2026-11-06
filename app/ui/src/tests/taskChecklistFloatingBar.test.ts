import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  TaskChecklistFloatingBar,
  type TaskChecklistData,
} from '@/components/chat/TaskChecklistFloatingBar'

describe('TaskChecklistFloatingBar', () => {
  it('returns null when hasChecklist is false', () => {
    const data: TaskChecklistData = {
      hasChecklist: false,
      totalSteps: 0,
      currentStep: 0,
      isRunning: false,
      items: [],
    }
    const html = renderToStaticMarkup(
      React.createElement(TaskChecklistFloatingBar, { checklistData: data })
    )
    expect(html).toBe('')
  })

  it('renders trigger capsule with step numbers and spinner when active', () => {
    const data: TaskChecklistData = {
      hasChecklist: true,
      totalSteps: 23,
      currentStep: 20,
      isRunning: true,
      items: [
        { id: '1', title: 'Task 1', status: 'completed' },
        { id: '20', title: 'Task 20', status: 'in_progress' },
        { id: '23', title: 'Task 23', status: 'pending' },
      ],
    }
    const html = renderToStaticMarkup(
      React.createElement(TaskChecklistFloatingBar, { checklistData: data })
    )
    expect(html).toContain('步骤 20 / 23')
    expect(html).toContain('lucide-loader2')
  })

  it('renders green checkmark on pill when all steps are completed', () => {
    const data: TaskChecklistData = {
      hasChecklist: true,
      totalSteps: 5,
      currentStep: 5,
      isRunning: false,
      items: [
        { id: '1', title: 'Task 1', status: 'completed' },
        { id: '2', title: 'Task 2', status: 'completed' },
        { id: '3', title: 'Task 3', status: 'completed' },
        { id: '4', title: 'Task 4', status: 'completed' },
        { id: '5', title: 'Task 5', status: 'completed' },
      ],
    }
    const html = renderToStaticMarkup(
      React.createElement(TaskChecklistFloatingBar, { checklistData: data })
    )
    expect(html).toContain('步骤 5 / 5')
    expect(html).toContain('lucide-check-circle2')
  })
})
