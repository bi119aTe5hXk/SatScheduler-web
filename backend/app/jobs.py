from __future__ import annotations

import logging
import asyncio
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger

from app.config import ENV
from app.db import Database
from app.executor import ScheduleExecutor
from app.planner import Planner
from app.schemas import TriggerMode
from app.service import configured_station_id, get_scheduler_settings, resolve_station
from app.push import alert_failed_receptions


logger = logging.getLogger(__name__)
SCHEDULE_JOB_ID = "automatic-schedule"
UPCOMING_REFRESH_JOB_ID = "automatic-upcoming-refresh"
RECEPTION_JOB_ID = "automatic-reception-refresh"


class AutomaticScheduler:
    def __init__(self, database: Database, planner: Planner, executor: ScheduleExecutor):
        self.database = database
        self.planner = planner
        self.executor = executor
        self.scheduler = AsyncIOScheduler(timezone=timezone.utc)
        self.upcoming_refreshing = False
        self.upcoming_lock = asyncio.Lock()
        self.reception_lock = asyncio.Lock()

    def start(self) -> None:
        self.scheduler.start()
        self.reschedule()

    def shutdown(self) -> None:
        if self.scheduler.running:
            self.scheduler.shutdown(wait=False)

    def reschedule(self) -> None:
        for job_id in (SCHEDULE_JOB_ID, UPCOMING_REFRESH_JOB_ID, RECEPTION_JOB_ID):
            if self.scheduler.get_job(job_id):
                self.scheduler.remove_job(job_id)
        settings = get_scheduler_settings(self.database)
        if settings.trigger_mode != TriggerMode.DISABLED:
            if settings.trigger_mode == TriggerMode.DAILY:
                station_timezone = self.database.get_setting(
                    "station_timezone", ENV.station_timezone or "UTC"
                )
                hour, minute = [int(part) for part in settings.daily_time_local.split(":")]
                trigger = CronTrigger(hour=hour, minute=minute, timezone=ZoneInfo(station_timezone))
            else:
                trigger = IntervalTrigger(hours=settings.interval_hours, timezone=timezone.utc)
            self.scheduler.add_job(
                self.run_once,
                trigger=trigger,
                id=SCHEDULE_JOB_ID,
                replace_existing=True,
                coalesce=True,
                max_instances=1,
                misfire_grace_time=3600,
            )
        if settings.upcoming_auto_refresh_enabled:
            self.scheduler.add_job(
                self.refresh_upcoming,
                trigger=IntervalTrigger(
                    hours=settings.upcoming_auto_refresh_hours, timezone=timezone.utc
                ),
                id=UPCOMING_REFRESH_JOB_ID,
                next_run_time=self.next_refresh(f"timeline", settings.upcoming_auto_refresh_hours),
                replace_existing=True,
                coalesce=True,
                max_instances=1,
                misfire_grace_time=3600,
            )

        if settings.reception_auto_refresh_enabled:
            self.scheduler.add_job(
                self.refresh_receptions, trigger=IntervalTrigger(
                    hours=settings.reception_auto_refresh_hours, timezone=timezone.utc
                ), id=RECEPTION_JOB_ID, next_run_time=self.next_refresh("reception", settings.reception_auto_refresh_hours),
                coalesce=True, max_instances=1, misfire_grace_time=3600,
            )

    def next_refresh(self, kind: str, hours: int) -> datetime:
        now = datetime.now(timezone.utc)
        try:
            station_id = configured_station_id(self.database)
            key = f"timeline:{station_id}" if kind == "timeline" else f"observations:{station_id}:0:first"
            entry = self.planner.client.cache.get_entry(key)
            if entry:
                return max(now, datetime.fromisoformat(entry["fetched_at"]) + timedelta(hours=hours))
        except ValueError:
            pass
        return now

    async def refresh_receptions(self, raise_errors: bool = False) -> None:
        async with self.reception_lock:
            try:
                station_id = configured_station_id(self.database)
                client = self.planner.client
                page = await client.observation_page(station_id, future=False, use_cache=False)
                client.cache.set_entry(f"observations:{station_id}:0:first", "observations",
                                       page, timedelta(hours=1))
                if get_scheduler_settings(self.database).reception_push_enabled:
                    await alert_failed_receptions(self.database, station_id, page["results"])
            except Exception:
                logger.exception("Reception refresh failed")
                if raise_errors:
                    raise

    async def run_once(self) -> dict | None:
        settings = get_scheduler_settings(self.database)
        try:
            station = await resolve_station(self.database, self.planner.client)
            self.database.set_setting("station_timezone", station.timezone)
            plan = await self.planner.make_plan(station, settings)
            return await self.executor.execute(
                station, plan.selected, settings, trigger_type="automatic"
            )
        except Exception:
            logger.exception("Automatic scheduling failed")
            return None

    async def refresh_upcoming(self, raise_errors: bool = False) -> None:
        async with self.upcoming_lock:
            self.upcoming_refreshing = True
            try:
                await self.planner.client.refresh_timeline(configured_station_id(self.database))
            except Exception:
                logger.exception("Upcoming refresh failed")
                if raise_errors:
                    raise
            finally:
                self.upcoming_refreshing = False

    def status(self) -> dict:
        job = self.scheduler.get_job(SCHEDULE_JOB_ID)
        refresh_job = self.scheduler.get_job(UPCOMING_REFRESH_JOB_ID)
        reception_job = self.scheduler.get_job(RECEPTION_JOB_ID)
        return {
            "enabled": job is not None,
            "next_run_at": job.next_run_time.isoformat() if job and job.next_run_time else None,
            "upcoming_refresh": {
                "enabled": refresh_job is not None,
                "next_run_at": refresh_job.next_run_time.isoformat()
                if refresh_job and refresh_job.next_run_time
                else None,
            },
            "reception_refresh": {
                "enabled": reception_job is not None,
                "next_run_at": reception_job.next_run_time.isoformat()
                if reception_job and reception_job.next_run_time else None,
            },
        }
