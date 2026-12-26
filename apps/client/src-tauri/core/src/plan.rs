//! 由任务推出提醒时刻。与 packages/domain/src/reminders.ts 和 dates.ts 的 toInstant 对应。
use jiff::{tz::TimeZone, Timestamp};
use serde_json::Value;

const MINUTE: i64 = 60_000;

/// 某时区的本地日期时刻对应的 Unix 毫秒。换算步骤与网页一致，落在夏令时缺口或重叠内时两端得到同一时刻。
fn to_instant(day: &str, time: &str, timezone: &str) -> Option<i64> {
    let wall = format!("{day}T{time}:00Z").parse::<Timestamp>().ok()?.as_millisecond();
    let zone = TimeZone::get(timezone).ok()?;
    let mut t = wall;
    for _ in 0..2 {
        let offset = i64::from(zone.to_offset(Timestamp::from_millisecond(t).ok()?).seconds()) * 1000;
        t += wall - (t + offset).div_euclid(MINUTE) * MINUTE;
    }
    Some(t)
}
/// 未完成且不在垃圾桶的任务的提醒时刻。没有提醒或数据不合规时为空。
pub fn remind_at(t: &Value) -> Option<i64> {
    if t["status"] != "todo" || !t["deleted_at"].is_null() { return None }
    let day = t["due_date"].as_str()?;
    let zone = t["timezone"].as_str()?;
    match t["start_time"].as_str() {
        Some(start) => Some(to_instant(day, start, zone)? - t["remind_before"].as_i64()?.checked_mul(MINUTE)?),
        None => to_instant(day, t["remind_time"].as_str()?, zone),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const TZ: &str = "Asia/Shanghai";

    fn at(patch: Value) -> Option<String> {
        let mut t = json!({ "status": "todo", "deleted_at": null, "due_date": null, "start_time": null, "remind_before": null, "remind_time": null, "timezone": TZ });
        for (k, v) in patch.as_object().unwrap() { t[k] = v.clone() }
        remind_at(&t).map(|ms| Timestamp::from_millisecond(ms).unwrap().to_string())
    }
    // 用例对应 packages/domain/test/reminders.test.ts
    #[test]
    fn 提前量() {
        for (before, utc) in [(0, "07:00"), (5, "06:55"), (10, "06:50"), (15, "06:45"), (30, "06:30"), (60, "06:00")] {
            assert_eq!(at(json!({ "due_date": "2026-12-25", "start_time": "15:00", "remind_before": before })), Some(format!("2026-12-25T{utc}:00Z")));
        }
        assert_eq!(at(json!({ "due_date": "2026-12-25", "start_time": "15:00" })), None);
    }
    #[test]
    fn 全天任务只在给出明确时刻后安排() {
        assert_eq!(at(json!({ "due_date": "2026-12-26" })), None);
        assert_eq!(at(json!({ "due_date": "2026-12-26", "remind_time": "09:00" })).unwrap(), "2026-12-26T01:00:00Z");
    }
    #[test]
    fn 按任务自己的时区换算() {
        let ny = |day: &str, time: &str| at(json!({ "due_date": day, "start_time": time, "remind_before": 0, "timezone": "America/New_York" })).unwrap();
        assert_eq!(ny("2027-03-13", "09:00"), "2027-03-13T14:00:00Z");
        assert_eq!(ny("2027-03-15", "09:00"), "2027-03-15T13:00:00Z");
        // 不存在的 02:30 与出现两次的 01:30，期望值取自网页版 toInstant
        assert_eq!(ny("2027-03-14", "02:30"), "2027-03-14T06:30:00Z");
        assert_eq!(ny("2027-11-07", "01:30"), "2027-11-07T05:30:00Z");
        assert_eq!(at(json!({ "due_date": "2027-03-13", "remind_time": "09:00", "timezone": "不存在" })), None);
        assert_eq!(at(json!({ "due_date": "坏数据", "remind_time": "09:00" })), None);
    }
    #[test]
    fn 结束的任务没有提醒() {
        for patch in [json!({ "status": "done" }), json!({ "status": "abandoned" }), json!({ "deleted_at": "2026-12-25T00:00:00.000Z" })] {
            let mut t = json!({ "due_date": "2026-12-25", "start_time": "15:00", "remind_before": 0 });
            assert!(at(t.clone()).is_some());
            t.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
            assert_eq!(at(t), None);
        }
    }
}
