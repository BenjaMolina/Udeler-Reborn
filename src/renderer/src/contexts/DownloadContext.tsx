import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState
} from 'react'
import type {
  AppSettings,
  Course,
  CurriculumItem,
  DownloadContextType,
  FailedDownloadTask,
  QueuedDownloadTask
} from 'src/preload/types/ipc-types'
import {
  isDownloadableCurriculumItem,
  resolveChapterIndex,
  shouldSkipLectureForQueue
} from '../utils/curriculum-order'
import {
  formatDownloadErrorMessage,
  removeFailedTaskById,
  upsertFailedTask
} from '../utils/failed-downloads'

const DownloadContext = createContext<DownloadContextType | undefined>(undefined)

export const DownloadProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  // --- GLOBAL STATES ---
  const [downloadProgress, setDownloadProgress] = useState<Record<number, string>>({})
  const [queueStatus, setQueueStatus] = useState<'idle' | 'running' | 'paused'>('idle')
  const [queueCount, setQueueCount] = useState<number>(0)
  const [queuedTasks, setQueuedTasks] = useState<QueuedDownloadTask[]>([])
  const [failedTasks, setFailedTasks] = useState<FailedDownloadTask[]>([])
  const [isPathAlertOpen, setIsPathAlertOpen] = useState<boolean>(false)

  // --- QUEUE WORKERS ---
  const downloadQueue = useRef<QueuedDownloadTask[]>([])
  const failedTasksRef = useRef<FailedDownloadTask[]>([])

  const [downloadPercentages, setDownloadPercentages] = useState<Record<number, number>>({})
  const [downloadSpeeds, setDownloadSpeeds] = useState<Record<number, number>>({})
  const [activeDownloads, setActiveDownloads] = useState<
    Record<number, { title: string; courseTitle: string }>
  >({})

  const activeWorkers = useRef<number>(0)
  const isQueuePaused = useRef<boolean>(false)
  const manualOverride = useRef<boolean>(false)
  const totalSessionItems = useRef<number>(0)
  const completedSessionItems = useRef<number>(0)

  useEffect(() => {
    const unsubscribe = window.api.onDownloadProgress((data) => {
      setDownloadPercentages((prev) => ({
        ...prev,
        [data.lectureId]: data.percentage
      }))
      setDownloadSpeeds((prev) => ({
        ...prev,
        [data.lectureId]: data.speed
      }))
    })

    return () => {
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    window.api.invoke('os-update-queue-menu', queueStatus)

    const activeKeys = Object.keys(activeDownloads)
    const totalActive = activeKeys.length

    if (queueStatus === 'idle' && totalActive === 0) {
      totalSessionItems.current = 0
      completedSessionItems.current = 0
      window.api.invoke('os-set-progress', -1)
      window.api.invoke('os-set-tray-tooltip', 'Udeler Reborn - Idle')
    } else {
      const sumOfActivePercentages = activeKeys.reduce(
        (acc, key) => acc + (downloadPercentages[parseInt(key)] || 0),
        0
      )
      const total = totalSessionItems.current || 1
      const completed = completedSessionItems.current

      let globalProgress = (completed + sumOfActivePercentages / 100) / total
      globalProgress = Math.min(1, Math.max(0.01, globalProgress))

      window.api.invoke('os-set-progress', globalProgress)
      window.api.invoke(
        'os-set-tray-tooltip',
        `Udeler: ${totalActive} active, ${queueCount} queued`
      )
    }
  }, [activeDownloads, downloadPercentages, queueCount, queueStatus])

  useEffect(() => {
    const loadSavedQueue = async (): Promise<void> => {
      const [savedQueue, savedFailed] = (await Promise.all([
        window.api.invoke('store-get', 'saved_queue'),
        window.api.invoke('store-get', 'saved_failed_tasks')
      ])) as [QueuedDownloadTask[] | undefined, FailedDownloadTask[] | undefined]

      if (savedQueue && savedQueue.length > 0) {
        downloadQueue.current = savedQueue
        setQueuedTasks([...savedQueue])
        setQueueCount(savedQueue.length)
        totalSessionItems.current = savedQueue.length
        setQueueStatus('paused')
      }

      if (savedFailed && savedFailed.length > 0) {
        failedTasksRef.current = savedFailed
        setFailedTasks(savedFailed)
        setDownloadProgress((prev) => {
          const next = { ...prev }
          for (const task of savedFailed) {
            if (next[task.item.id] !== 'downloading' && next[task.item.id] !== 'success') {
              next[task.item.id] = 'error'
            }
          }
          return next
        })
      }
    }
    loadSavedQueue()
  }, [])

  const updateFailedTasks = useCallback(
    (updater: (prev: FailedDownloadTask[]) => FailedDownloadTask[]): void => {
      const next = updater(failedTasksRef.current)
      failedTasksRef.current = next
      setFailedTasks(next)
      window.api.invoke('store-set', 'saved_failed_tasks', next)
    },
    []
  )

  const syncQueueToDisk = useCallback((): void => {
    setQueuedTasks([...downloadQueue.current])
    setQueueCount(downloadQueue.current.length)
    window.api.invoke('store-set', 'saved_queue', downloadQueue.current)
  }, [])

  const moveQueueItem = useCallback(
    (fromIndex: number, toIndex: number): void => {
      if (
        fromIndex < 0 ||
        fromIndex >= downloadQueue.current.length ||
        toIndex < 0 ||
        toIndex >= downloadQueue.current.length
      ) {
        return
      }
      const [item] = downloadQueue.current.splice(fromIndex, 1)
      downloadQueue.current.splice(toIndex, 0, item)
      setQueuedTasks([...downloadQueue.current])
      syncQueueToDisk()
    },
    [syncQueueToDisk]
  )

  const prioritizeQueueItem = useCallback(
    (lectureId: number): void => {
      const idx = downloadQueue.current.findIndex((q) => q.item.id === lectureId)
      if (idx > 0) {
        const [item] = downloadQueue.current.splice(idx, 1)
        downloadQueue.current.unshift(item)
        setQueuedTasks([...downloadQueue.current])
        syncQueueToDisk()
      }
    },
    [syncQueueToDisk]
  )

  const removeQueueItem = useCallback(
    (lectureId: number): void => {
      downloadQueue.current = downloadQueue.current.filter((q) => q.item.id !== lectureId)
      setQueuedTasks([...downloadQueue.current])
      setDownloadProgress((prev) => {
        const next = { ...prev }
        delete next[lectureId]
        return next
      })
      syncQueueToDisk()
    },
    [syncQueueToDisk]
  )

  const validateDownloadPath = async (): Promise<boolean> => {
    const settings = (await window.api.invoke('store-get', 'app_settings')) as
      { downloadPath?: string } | undefined
    if (!settings || !settings.downloadPath) {
      setIsPathAlertOpen(true)
      return false
    }
    return true
  }

  const handleDownloadItem = async (
    course: Course,
    item: CurriculumItem,
    chapterTitle: string,
    lectureIndex: number,
    chapterIndex?: number
  ): Promise<void> => {
    if (!course) return
    setDownloadProgress((prev) => ({ ...prev, [item.id]: 'downloading' }))
    updateFailedTasks((prev) => removeFailedTaskById(prev, item.id))

    setActiveDownloads((prev) => ({
      ...prev,
      [item.id]: { title: item.title, courseTitle: course.title }
    }))

    let downloadType = 'Video'
    if (item._class === 'quiz') downloadType = 'Quiz'
    else if (item.asset?.asset_type === 'Article') downloadType = 'Article'
    else if (item.asset?.asset_type === 'E-Book') downloadType = 'E-Book'
    else if (item.asset?.asset_type === 'File') downloadType = 'File'

    const request = {
      courseId: course.id,
      courseUrl: course.url,
      courseTitle: course.title,
      chapterTitle: chapterTitle || 'Uncategorized',
      chapterIndex,
      lectureId: item.id,
      lectureTitle: item.title,
      lectureIndex: lectureIndex,
      type: downloadType as 'Video' | 'Article' | 'Quiz' | 'File' | 'E-Book',
      timeEstimation: item.asset?.time_estimation
    }

    let isPaused = false
    let isCanceled = false

    try {
      const result = await window.api.invoke('start-download', request)

      if (result === 'USER_PAUSED') throw new Error('USER_PAUSED')
      if (result === 'USER_CANCELED') throw new Error('USER_CANCELED')

      setDownloadProgress((prev) => ({ ...prev, [item.id]: 'success' }))
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)

      if (errorMessage.includes('USER_PAUSED')) {
        setDownloadProgress((prev) => ({ ...prev, [item.id]: 'paused' }))
        downloadQueue.current.unshift({
          course,
          item,
          chapterTitle,
          chapterIndex,
          index: lectureIndex
        })
        isPaused = true
      } else if (errorMessage.includes('USER_CANCELED')) {
        isPaused = true
        isCanceled = true
      } else if (errorMessage.includes('DRM protected')) {
        setDownloadProgress((prev) => ({ ...prev, [item.id]: 'drm' }))
        window.api.invoke('store-set', `drm_${course.id}.${item.id}`, true)
      } else {
        console.error('Download Failed:', error)
        setDownloadProgress((prev) => ({ ...prev, [item.id]: 'error' }))
        updateFailedTasks((prev) =>
          upsertFailedTask(prev, {
            course,
            item,
            chapterTitle: chapterTitle || 'Uncategorized',
            chapterIndex,
            index: lectureIndex,
            error: formatDownloadErrorMessage(error),
            failedAt: new Date().toISOString()
          })
        )
      }
    } finally {
      if (!isPaused && !isCanceled) {
        completedSessionItems.current++
      } else if (isCanceled) {
        totalSessionItems.current--
      }

      if (!isPaused) {
        setActiveDownloads((prev) => {
          const newMap = { ...prev }
          delete newMap[item.id]
          return newMap
        })
      }
    }
  }

  const processQueue = async (): Promise<void> => {
    if (isQueuePaused.current) return
    if (activeWorkers.current >= 3) return

    const nextTask = downloadQueue.current.shift()
    setQueuedTasks([...downloadQueue.current])
    setQueueCount(downloadQueue.current.length)

    if (!nextTask) {
      if (activeWorkers.current === 0) {
        setQueueStatus('idle')
        manualOverride.current = false
      }
      return
    }

    activeWorkers.current++
    processQueue()

    try {
      await handleDownloadItem(
        nextTask.course,
        nextTask.item,
        nextTask.chapterTitle,
        nextTask.index,
        nextTask.chapterIndex
      )
    } catch {
      console.error('Worker failed on item', nextTask.item.id)
    } finally {
      syncQueueToDisk()
      activeWorkers.current--
      processQueue()
    }
  }

  const isDrmSidecarEnabled = async (): Promise<boolean> => {
    const config = (await window.api.invoke('get-drm-config')) as { enabled?: boolean } | undefined
    return Boolean(config?.enabled)
  }

  const loadCourseDiskAndDrmState = async (
    course: Course,
    allowDrm = false
  ): Promise<{
    localDiskState: Record<number, string>
    drmState: Record<string, boolean>
    hydratedStatuses: Record<number, string>
  }> => {
    const [rawDisk, rawDrm] = (await Promise.all([
      window.api.invoke('check-local-downloads', course.title),
      window.api.invoke('store-get', `drm_${course.id}`)
    ])) as [Record<number, string> | undefined, Record<string, boolean> | undefined]

    const localDiskState = rawDisk || {}
    const drmState = rawDrm || {}
    const hydratedStatuses: Record<number, string> = {}

    for (const [idStr, status] of Object.entries(localDiskState)) {
      if (status === 'success') {
        hydratedStatuses[parseInt(idStr, 10)] = 'success'
      }
    }
    for (const [idStr, isDrm] of Object.entries(drmState)) {
      if (isDrm && !allowDrm && localDiskState[parseInt(idStr, 10)] !== 'success') {
        hydratedStatuses[parseInt(idStr, 10)] = 'drm'
      }
    }

    return { localDiskState, drmState, hydratedStatuses }
  }

  const mergeHydratedStatuses = (hydratedStatuses: Record<number, string>): void => {
    if (Object.keys(hydratedStatuses).length === 0) return
    setDownloadProgress((prev) => {
      const next = { ...prev }
      for (const [idStr, status] of Object.entries(hydratedStatuses)) {
        const id = parseInt(idStr, 10)
        if (next[id] !== 'downloading') {
          next[id] = status
        }
      }
      return next
    })
  }

  const startDownloadQueue = async (
    course: Course,
    curriculum: CurriculumItem[],
    currentChapterTitle: string
  ): Promise<number> => {
    if (!course || curriculum.length === 0) return 0

    const isValid = await validateDownloadPath()
    if (!isValid) return 0

    const settings = (await window.api.invoke('store-get', 'app_settings')) as
      AppSettings | undefined
    let isWithinScheduleWindow = true

    if (settings?.scheduleEnabled && settings?.scheduleStart && settings?.scheduleEnd) {
      const now = new Date()
      const currentMinutes = now.getHours() * 60 + now.getMinutes()
      const [startH, startM] = settings.scheduleStart.split(':').map(Number)
      const [endH, endM] = settings.scheduleEnd.split(':').map(Number)
      const startMinutes = startH * 60 + startM
      const endMinutes = endH * 60 + endM

      if (startMinutes < endMinutes) {
        isWithinScheduleWindow = currentMinutes >= startMinutes && currentMinutes < endMinutes
      } else {
        isWithinScheduleWindow = currentMinutes >= startMinutes || currentMinutes < endMinutes
      }
    }

    const allowDrm = await isDrmSidecarEnabled()
    const { localDiskState, drmState, hydratedStatuses } = await loadCourseDiskAndDrmState(
      course,
      allowDrm
    )
    mergeHydratedStatuses(hydratedStatuses)

    let trackingTitle = currentChapterTitle
    let trackingChapterIndex: number | undefined
    let chapterCounter = 0
    let lectureCounter = 1
    const newTasks: typeof downloadQueue.current = []

    for (const item of curriculum) {
      if (item._class === 'chapter') {
        trackingTitle = item.title
        if (item.id !== -999) {
          chapterCounter++
        }
        trackingChapterIndex = resolveChapterIndex(item, chapterCounter)
        continue
      }

      const currentIndex = lectureCounter++
      if (!isDownloadableCurriculumItem(item._class)) continue

      const isAlreadyQueued =
        downloadQueue.current.some((q) => q.item.id === item.id) ||
        newTasks.some((q) => q.item.id === item.id)

      if (
        shouldSkipLectureForQueue({
          memoryStatus: downloadProgress[item.id],
          diskStatus: localDiskState[item.id],
          isDrm: Boolean(drmState[String(item.id)]) || item.isDrm === true,
          isAlreadyQueued,
          allowDrm
        })
      ) {
        continue
      }

      newTasks.push({
        course,
        item,
        chapterTitle: trackingTitle,
        chapterIndex: trackingChapterIndex,
        index: currentIndex
      })
    }

    if (newTasks.length === 0) return 0

    totalSessionItems.current += newTasks.length
    downloadQueue.current = [...downloadQueue.current, ...newTasks]
    setQueueCount(downloadQueue.current.length)

    const shouldRun = isWithinScheduleWindow || manualOverride.current

    if (shouldRun) {
      isQueuePaused.current = false
      setQueueStatus('running')
      const availableWorkers = Math.max(0, 3 - activeWorkers.current)
      for (let i = 0; i < availableWorkers; i++) {
        setTimeout(processQueue, i * 500)
      }
    } else {
      isQueuePaused.current = true
      setQueueStatus('paused')
    }

    syncQueueToDisk()
    return newTasks.length
  }

  const startBatchDownloadQueue = async (
    courseList: { course: Course; curriculum: CurriculumItem[] }[]
  ): Promise<number> => {
    if (courseList.length === 0) return 0
    const isValid = await validateDownloadPath()
    if (!isValid) return 0

    const settings = (await window.api.invoke('store-get', 'app_settings')) as
      AppSettings | undefined

    let isWithinScheduleWindow = true
    if (settings?.scheduleEnabled && settings?.scheduleStart && settings?.scheduleEnd) {
      const now = new Date()
      const currentMinutes = now.getHours() * 60 + now.getMinutes()
      const [startH, startM] = settings.scheduleStart.split(':').map(Number)
      const [endH, endM] = settings.scheduleEnd.split(':').map(Number)
      const startMinutes = startH * 60 + startM
      const endMinutes = endH * 60 + endM
      if (startMinutes < endMinutes) {
        isWithinScheduleWindow = currentMinutes >= startMinutes && currentMinutes < endMinutes
      } else {
        isWithinScheduleWindow = currentMinutes >= startMinutes || currentMinutes < endMinutes
      }
    }

    const newTasks: typeof downloadQueue.current = []
    const mergedHydratedStatuses: Record<number, string> = {}
    const allowDrm = await isDrmSidecarEnabled()

    for (const entry of courseList) {
      const { course, curriculum } = entry
      const { localDiskState, drmState, hydratedStatuses } = await loadCourseDiskAndDrmState(
        course,
        allowDrm
      )
      Object.assign(mergedHydratedStatuses, hydratedStatuses)

      let trackingTitle = 'Uncategorized'
      let trackingChapterIndex: number | undefined
      let chapterCounter = 0
      let lectureCounter = 1

      for (const item of curriculum) {
        if (item._class === 'chapter') {
          trackingTitle = item.title
          if (item.id !== -999) {
            chapterCounter++
          }
          trackingChapterIndex = resolveChapterIndex(item, chapterCounter)
          continue
        }
        const currentIndex = lectureCounter++
        if (!isDownloadableCurriculumItem(item._class)) continue
        const isAlreadyQueued =
          downloadQueue.current.some((q) => q.item.id === item.id) ||
          newTasks.some((q) => q.item.id === item.id)

        if (
          shouldSkipLectureForQueue({
            memoryStatus: downloadProgress[item.id],
            diskStatus: localDiskState[item.id],
            isDrm: Boolean(drmState[String(item.id)]) || item.isDrm === true,
            isAlreadyQueued,
            allowDrm
          })
        ) {
          continue
        }

        newTasks.push({
          course,
          item,
          chapterTitle: trackingTitle,
          chapterIndex: trackingChapterIndex,
          index: currentIndex
        })
      }
    }

    mergeHydratedStatuses(mergedHydratedStatuses)

    if (newTasks.length === 0) return 0
    totalSessionItems.current += newTasks.length
    downloadQueue.current = [...downloadQueue.current, ...newTasks]
    setQueueCount(downloadQueue.current.length)

    const shouldRun = isWithinScheduleWindow || manualOverride.current
    if (shouldRun) {
      isQueuePaused.current = false
      setQueueStatus('running')
      const availableWorkers = Math.max(0, 3 - activeWorkers.current)
      for (let i = 0; i < availableWorkers; i++) {
        setTimeout(processQueue, i * 500)
      }
    } else {
      isQueuePaused.current = true
      setQueueStatus('paused')
    }
    syncQueueToDisk()
    return newTasks.length
  }

  const enqueueTasksForRetry = (tasks: FailedDownloadTask[]): void => {
    const toQueue: QueuedDownloadTask[] = tasks
      .filter((task) => {
        const isAlreadyQueued = downloadQueue.current.some((q) => q.item.id === task.item.id)
        const isDownloading = downloadProgress[task.item.id] === 'downloading'
        return !isAlreadyQueued && !isDownloading
      })
      .map(({ course, item, chapterTitle, chapterIndex, index }) => ({
        course,
        item,
        chapterTitle,
        chapterIndex,
        index
      }))

    if (toQueue.length === 0) return

    totalSessionItems.current += toQueue.length
    downloadQueue.current = [...downloadQueue.current, ...toQueue]
    syncQueueToDisk()

    manualOverride.current = true
    isQueuePaused.current = false
    setQueueStatus('running')
    const availableWorkers = Math.max(0, 3 - activeWorkers.current)
    for (let i = 0; i < availableWorkers; i++) {
      setTimeout(processQueue, i * 500)
    }
  }

  const retryFailedItem = (lectureId: number): void => {
    const task = failedTasksRef.current.find((t) => t.item.id === lectureId)
    if (!task) return

    updateFailedTasks((prev) => removeFailedTaskById(prev, lectureId))
    setDownloadProgress((prev) => {
      if (prev[lectureId] !== 'error') return prev
      const next = { ...prev }
      delete next[lectureId]
      return next
    })
    enqueueTasksForRetry([task])
  }

  const retryAllFailed = (): void => {
    const tasks = [...failedTasksRef.current]
    if (tasks.length === 0) return

    updateFailedTasks(() => [])
    setDownloadProgress((prev) => {
      const next = { ...prev }
      for (const task of tasks) {
        if (next[task.item.id] === 'error') {
          delete next[task.item.id]
        }
      }
      return next
    })
    enqueueTasksForRetry(tasks)
  }

  const dismissFailedItem = useCallback(
    (lectureId: number): void => {
      updateFailedTasks((prev) => removeFailedTaskById(prev, lectureId))
      setDownloadProgress((prev) => {
        if (prev[lectureId] !== 'error') return prev
        const next = { ...prev }
        delete next[lectureId]
        return next
      })
    },
    [updateFailedTasks]
  )

  const clearFailedTasks = useCallback((): void => {
    const idsToClear = new Set(failedTasksRef.current.map((t) => t.item.id))
    updateFailedTasks(() => [])
    if (idsToClear.size === 0) return
    setDownloadProgress((prev) => {
      const next = { ...prev }
      for (const id of idsToClear) {
        if (next[id] === 'error') {
          delete next[id]
        }
      }
      return next
    })
  }, [updateFailedTasks])

  const pauseQueue = useCallback((): void => {
    manualOverride.current = false
    isQueuePaused.current = true
    setQueueStatus('paused')

    Object.entries(downloadProgress).forEach(([idStr, status]) => {
      if (status === 'downloading') {
        const id = parseInt(idStr)
        window.api.invoke('pause-download', id)
      }
    })
    syncQueueToDisk()
  }, [downloadProgress, syncQueueToDisk])

  const resumeQueue = useCallback((): void => {
    manualOverride.current = true
    isQueuePaused.current = false
    setQueueStatus('running')

    const availableWorkers = Math.max(0, 3 - activeWorkers.current)
    for (let i = 0; i < availableWorkers; i++) {
      setTimeout(processQueue, i * 500)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const schedulePause = useCallback((): void => {
    if (manualOverride.current || isQueuePaused.current) return
    isQueuePaused.current = true
    setQueueStatus('paused')

    Object.entries(downloadProgress).forEach(([idStr, status]) => {
      if (status === 'downloading') {
        const id = parseInt(idStr)
        window.api.invoke('pause-download', id)
      }
    })
    syncQueueToDisk()
  }, [downloadProgress, syncQueueToDisk])

  const scheduleResume = useCallback((): void => {
    manualOverride.current = false
    if (!isQueuePaused.current) return

    isQueuePaused.current = false
    setQueueStatus('running')

    const availableWorkers = Math.max(0, 3 - activeWorkers.current)
    for (let i = 0; i < availableWorkers; i++) {
      setTimeout(processQueue, i * 500)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const cancelQueue = useCallback((): void => {
    manualOverride.current = false
    isQueuePaused.current = true
    setQueueStatus('idle')
    downloadQueue.current = []
    setQueueCount(0)

    Object.entries(downloadProgress).forEach(([idStr, status]) => {
      if (status === 'downloading') {
        const id = parseInt(idStr)
        window.api.invoke('cancel-download', id)

        setDownloadProgress((prev) => {
          const newMap = { ...prev }
          delete newMap[id]
          return newMap
        })

        setActiveDownloads((prev) => {
          const newMap = { ...prev }
          delete newMap[id]
          return newMap
        })
      }
    })

    syncQueueToDisk()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const unsubPause = window.api.onSchedulePause(() => {
      if (queueStatus === 'running') schedulePause()
    })

    const unsubResume = window.api.onScheduleResume(() => {
      if (queueStatus === 'paused' && downloadQueue.current.length > 0) {
        scheduleResume()
      } else {
        manualOverride.current = false
      }
    })

    const unsubTray = window.api.onTrayAction((action) => {
      if (action === 'pause') pauseQueue()
      else if (action === 'resume') resumeQueue()
      else if (action === 'cancel') cancelQueue()
    })

    return () => {
      unsubPause()
      unsubResume()
      unsubTray()
    }
  }, [queueStatus, schedulePause, scheduleResume, pauseQueue, resumeQueue, cancelQueue])

  return (
    <DownloadContext.Provider
      value={{
        downloadProgress,
        setDownloadProgress,
        downloadPercentages,
        downloadSpeeds,
        activeDownloads,
        queueStatus,
        queueCount,
        queuedTasks,
        failedTasks,
        isPathAlertOpen,
        setIsPathAlertOpen,
        validateDownloadPath,
        handleDownloadItem,
        startDownloadQueue,
        startBatchDownloadQueue,
        pauseQueue,
        resumeQueue,
        cancelQueue,
        moveQueueItem,
        removeQueueItem,
        prioritizeQueueItem,
        retryFailedItem,
        retryAllFailed,
        dismissFailedItem,
        clearFailedTasks
      }}
    >
      {children}
    </DownloadContext.Provider>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export const useDownload = (): DownloadContextType => {
  const context = useContext(DownloadContext)
  if (context === undefined) {
    throw new Error('useDownload must be used within a DownloadProvider')
  }
  return context
}
