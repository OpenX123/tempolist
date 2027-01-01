//! 实体、改动和冲突的规则。与 packages/domain/src/commands.ts、packages/storage/src/conflicts.ts 对应，两边一起改。
use serde::ser::{Serialize, SerializeStruct, Serializer};
use serde::Deserialize;
use jiff::{civil::{Date, Weekday}, ToSpan};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Entity { List, Tag, Filter, Task, Checklist, Comment, History }
use Entity::*;
impl Entity {
    pub const ALL: [Entity; 7] = [List, Tag, Filter, Task, Checklist, Comment, History];
    pub fn name(self) -> &'static str {
        ["list", "tag", "filter", "task", "checklist", "comment", "history"][self as usize]
    }
    pub fn parse(name: &str) -> Option<Entity> { Entity::ALL.into_iter().find(|e| e.name() == name) }
}

pub type Row = Arc<Value>;
pub type Fields = Map<String, Value>;
/// 按实体类型和 ID 索引。克隆只加引用，改动哪类实体才复制哪一张表。
#[derive(Clone, Default)]
pub struct State([Arc<BTreeMap<String, Row>>; 7]);
impl State {
    pub fn table(&self, e: Entity) -> &BTreeMap<String, Row> { &self.0[e as usize] }
    pub fn get(&self, e: Entity, id: &str) -> Option<&Row> { self.table(e).get(id) }
    pub fn insert(&mut self, e: Entity, id: String, row: Row) { Arc::make_mut(&mut self.0[e as usize]).insert(id, row); }
    pub fn merge(&mut self, changes: &[Change]) {
        for c in changes {
            match &c.data {
                Some(row) => self.insert(c.entity, c.id.clone(), row.clone()),
                None => { Arc::make_mut(&mut self.0[c.entity as usize]).remove(&c.id); }
            }
        }
    }
    pub fn json(&self) -> Value {
        let table = |e: Entity| Value::Object(self.table(e).iter().map(|(id, row)| (id.clone(), Value::clone(row))).collect());
        Value::Object(Entity::ALL.into_iter().map(|e| (e.name().into(), table(e))).collect())
    }
    pub fn diff(&self, to: &State) -> Vec<Change> {
        let mut out = vec![];
        for entity in Entity::ALL {
            let (a, b) = (&self.0[entity as usize], &to.0[entity as usize]);
            if Arc::ptr_eq(a, b) { continue }
            out.extend(b.iter().filter(|(id, row)| !a.get(*id).is_some_and(|old| Arc::ptr_eq(old, row) || same(old, row)))
                .map(|(id, row)| Change { entity, id: id.clone(), data: Some(row.clone()) }));
            out.extend(a.keys().filter(|id| !b.contains_key(*id)).map(|id| Change { entity, id: id.clone(), data: None }));
        }
        out
    }
    /// 实体的完整内容。任务带上检查项。
    pub fn whole(&self, entity: Entity, id: &str) -> Vec<Change> {
        let row = self.get(entity, id).map(|r| Change { entity, id: id.into(), data: Some(r.clone()) });
        let items = self.table(Checklist).iter().filter(|(_, c)| entity == Task && c["task_id"] == id)
            .map(|(id, c)| Change { entity: Checklist, id: id.clone(), data: Some(c.clone()) });
        row.into_iter().chain(items).collect()
    }
}

/// data 为空表示已删除。
#[derive(Clone, Debug, Deserialize)]
pub struct Change { pub entity: Entity, pub id: String, pub data: Option<Row> }
impl Serialize for Change {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut out = s.serialize_struct("Change", 4)?;
        out.serialize_field("entity", &self.entity)?;
        out.serialize_field("id", &self.id)?;
        out.serialize_field("deleted", &self.data.is_none())?;
        out.serialize_field("data", &self.data)?;
        out.end()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action { Create, Update, Delete }
#[derive(Clone, Debug, serde::Serialize, Deserialize)]
pub struct Mutation {
    pub entity: Entity,
    pub id: String,
    pub action: Action,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_version: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<Fields>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<Fields>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub if_absent: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub if_untouched: Option<bool>,
}
impl Mutation {
    fn field(&self, key: &str) -> Option<&str> { self.changes.as_ref()?.get(key)?.as_str() }
    /// 只更新了 updated_at。
    fn is_touch(&self) -> bool { self.action == Action::Update && self.changes.iter().flat_map(|c| c.keys()).all(|k| k == "updated_at") }
}

#[derive(Clone, Debug, serde::Serialize, Deserialize)]
pub struct ServerConflict { pub entity: Entity, pub id: String, pub reason: String, pub fields: Vec<String>, pub current: Option<Value> }
#[derive(Clone, Debug, serde::Serialize, Deserialize)]
pub struct OpError { pub code: String, pub message: String }
#[derive(Clone, Debug, Deserialize)]
pub struct OpResult {
    pub operation_id: String,
    pub status: String,
    pub seq: Option<i64>,
    #[serde(default)]
    pub conflicts: Vec<ServerConflict>,
    pub error: Option<OpError>,
}
impl OpResult {
    pub fn failed(&self) -> bool { self.status == "conflict" || self.status == "rejected" }
}
#[derive(Clone, Debug, serde::Serialize, Deserialize)]
pub struct StoredConflict {
    pub id: String,
    pub created_at: String,
    pub mutations: Vec<Mutation>,
    pub conflict: ServerConflict,
    pub message: Option<String>,
    pub local: Vec<Change>,
}

fn strings(v: Option<&Value>) -> Vec<&str> { v.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect() }
/// 标签按增减合并。待发改动叠加到他端新值上时，不抹掉他端加的标签。
fn merge_tags(row: &Value, m: &Mutation) -> Option<Value> {
    let next = strings(Some(m.changes.as_ref()?.get("tag_ids")?));
    let base = strings(Some(m.base.as_ref()?.get("tag_ids")?));
    let mut out: Vec<&str> = strings(row.get("tag_ids")).into_iter().filter(|t| next.contains(t) || !base.contains(t)).collect();
    for t in next { if !base.contains(&t) && !out.contains(&t) { out.push(t) } }
    Some(out.into())
}
/// 应用改动，返回受影响实体的新值。规则与 server/app/sync/service.py 的 apply 一致。
pub fn apply_local(s: &State, mutations: &[Mutation]) -> Vec<Change> {
    struct Work<'a> { s: &'a State, out: Vec<Change>, at: HashMap<(Entity, String), usize> }
    impl Work<'_> {
        fn get(&self, e: Entity, id: &str) -> Option<Row> {
            match self.at.get(&(e, id.to_string())) { Some(&i) => self.out[i].data.clone(), None => self.s.get(e, id).cloned() }
        }
        fn put(&mut self, entity: Entity, id: &str, data: Option<Row>) {
            let c = Change { entity, id: id.into(), data };
            match self.at.get(&(entity, c.id.clone())) {
                Some(&i) => self.out[i] = c,
                None => { self.at.insert((entity, c.id.clone()), self.out.len()); self.out.push(c) }
            }
        }
        fn find(&self, e: Entity, hit: impl Fn(&Value) -> bool) -> Vec<(String, Row)> {
            let stored = self.s.table(e).iter().filter(|(id, _)| !self.at.contains_key(&(e, id.to_string()))).map(|(id, r)| (id, r));
            let changed = self.out.iter().filter(|c| c.entity == e).filter_map(|c| Some((&c.id, c.data.as_ref()?)));
            stored.chain(changed).filter(|(_, r)| hit(r)).map(|(id, r)| (id.clone(), r.clone())).collect()
        }
        fn edit(&mut self, e: Entity, hit: impl Fn(&Value) -> bool, key: &str, value: impl Fn(&Value) -> Value) {
            for (id, row) in self.find(e, hit) {
                let Some(mut next) = row.as_object().cloned() else { continue };
                next.insert(key.into(), value(&row));
                self.put(e, &id, Some(Value::Object(next).into()));
            }
        }
        fn remove(&mut self, e: Entity, hit: impl Fn(&Value) -> bool) { for (id, _) in self.find(e, hit) { self.put(e, &id, None) } }
    }
    let mut w = Work { s, out: vec![], at: HashMap::new() };
    for m in mutations {
        let row = w.get(m.entity, &m.id);
        let id = m.id.as_str();
        match (m.action, row) {
            (Action::Create, None) => {
                let mut data = m.changes.clone().unwrap_or_default();
                data.insert("id".into(), id.into());
                data.insert("version".into(), 0.into());
                w.put(m.entity, id, Some(Value::Object(data).into()));
            }
            (Action::Update, Some(row)) => {
                let mut data = row.as_object().cloned().unwrap_or_default();
                data.extend(m.changes.clone().unwrap_or_default());
                if let Some(tags) = merge_tags(&row, m) { data.insert("tag_ids".into(), tags); }
                w.put(m.entity, id, Some(Value::Object(data).into()));
            }
            (Action::Delete, Some(_)) => {
                w.put(m.entity, id, None);
                match m.entity {
                    Task => {
                        for e in [Checklist, Comment, History] { w.remove(e, |c| c["task_id"] == id) }
                        w.edit(Task, |t| t["parent_id"] == id, "parent_id", |_| Value::Null);
                    }
                    List => {
                        w.edit(Task, |t| t["list_id"] == id, "list_id", |_| Value::Null);
                        w.remove(Filter, |f| f["criteria"]["list_id"] == id);
                    }
                    Tag => {
                        w.edit(Task, |t| strings(t.get("tag_ids")).contains(&id), "tag_ids", |t| strings(t.get("tag_ids")).into_iter().filter(|x| *x != id).collect());
                        w.remove(Filter, |f| f["criteria"]["tag_id"] == id);
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    w.out
}

/// 按内容比较。服务端返回的键序、标签顺序和数字写法（1 与 1.0）可能不同，都不算改动。
pub fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x == y || x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            let sorted = |v: &[Value]| { let mut v: Vec<_> = v.iter().map(Value::to_string).collect(); v.sort(); v };
            x.len() == y.len() && (x == y || sorted(x) == sorted(y))
        }
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w))),
        _ => a == b,
    }
}

/// 完成一次。与 commands.ts 的 completeTask 对应：重复任务在同一操作内生成唯一的下一项，检查项一并带过去。
pub fn complete(s: &State, id: &str, at: &str) -> Vec<Mutation> {
    let Some(t) = s.get(Task, id).filter(|t| t["status"] == "todo" && t["deleted_at"].is_null()) else { return vec![] };
    let fields = |v: Value| match v { Value::Object(f) => f, _ => Fields::new() };
    let create = |entity: Entity, id: String, data: Value| {
        let mut changes = fields(data);
        for key in ["created_at", "updated_at"] { changes.insert(key.into(), at.into()); }
        Mutation { entity, id, action: Action::Create, base_version: None, changes: Some(changes), base: None, if_absent: Some(true), if_untouched: None }
    };
    let mut out = vec![Mutation {
        entity: Task, id: id.into(), action: Action::Update, base_version: t["version"].as_i64(),
        changes: Some(fields(json!({ "status": "done", "completed_at": at, "updated_at": at }))),
        base: Some(fields(json!({ "status": t["status"], "completed_at": t["completed_at"] }))), if_absent: None, if_untouched: None,
    }, create(History, Uuid::new_v4().to_string(), json!({ "task_id": id, "action": "completed", "detail": {} }))];
    let due = t["due_date"].as_str().zip(t["repeat"].as_str()).and_then(|(due, repeat)| next_due(due, repeat, t["repeat_anchor"].as_str()));
    let (Some(due), Some(next)) = (due, successor(id).filter(|n| s.get(Task, n).is_none())) else { return out };
    let mut data = Value::clone(t);
    if let Some(end) = t["end_date"].as_str() {
        let shifted = || -> Option<Date> {
            let start = t["due_date"].as_str()?.parse::<Date>().ok()?;
            let span = start.until(end.parse::<Date>().ok()?).ok()?;
            due.parse::<Date>().ok()?.checked_add(span).ok()
        };
        let Some(next_end) = shifted() else { return out };
        data["end_date"] = next_end.to_string().into();
    }
    if let Some(row) = data.as_object_mut() {
        for key in ["id", "version"] { row.remove(key); }
        row.extend(fields(json!({
            "status": "todo", "progress": 0, "completed_at": null, "deleted_at": null, "reschedule_count": 0, "due_date": due,
            "series_id": t["series_id"].as_str().unwrap_or(id), "prev_id": id,
        })));
    }
    out.push(create(Task, next.clone(), data));
    let mut items: Vec<_> = s.table(Checklist).iter().filter(|(_, c)| c["task_id"] == id).collect();
    items.sort_by(|(_, a), (_, b)| f64::total_cmp(&a["sort_order"].as_f64().unwrap_or(0.0), &b["sort_order"].as_f64().unwrap_or(0.0))
        .then_with(|| a["created_at"].as_str().cmp(&b["created_at"].as_str())));
    for (item, c) in items {
        let (Ok(space), title, order) = (Uuid::parse_str(&next), &c["title"], &c["sort_order"]) else { continue };
        out.push(create(Checklist, Uuid::new_v5(&space, item.as_bytes()).to_string(), json!({ "task_id": next, "title": title, "is_done": false, "sort_order": order })));
    }
    out
}
/// 以本次计划日推算下一次。与 dates.ts 的 nextDue 对应。
fn next_due(due: &str, repeat: &str, anchor: Option<&str>) -> Option<String> {
    let day: Date = due.parse().ok()?;
    let anchor: Date = anchor.unwrap_or(due).parse().ok()?;
    let months = |n: i64| {
        let first = day.first_of_month().checked_add(n.months()).ok()?;
        first.with().day(anchor.day().min(first.days_in_month())).build().ok()
    };
    Some(match repeat {
        "daily" => day.tomorrow().ok()?,
        "weekly" => day.checked_add(7.days()).ok()?,
        "monthly" => months(1)?,
        "yearly" => months(12)?,
        _ => {
            let mut next = day.tomorrow().ok()?;
            while matches!(next.weekday(), Weekday::Saturday | Weekday::Sunday) { next = next.tomorrow().ok()?; }
            next
        }
    }.to_string())
}

fn successor(task: &str) -> Option<String> { Some(Uuid::new_v5(&Uuid::parse_str(task).ok()?, b"next").to_string()) }
fn history_field(m: &Mutation) -> Option<&'static str> {
    if m.entity != History { return None }
    Some(match m.field("action")? {
        "completed" | "reopened" | "abandoned" => "status",
        "rescheduled" => "due_date",
        "trashed" | "restored" => "deleted_at",
        _ => return None,
    })
}
/// 随主字段派生的值。主字段留在冲突里时一起留下。
fn follows(key: &str) -> Option<&'static str> {
    match key { "completed_at" | "progress" => Some("status"), "reschedule_count" => Some("due_date"), _ => None }
}
/// 把一次更新按字段切成冲突部分和其余部分。
fn cut(m: &Mutation, hit: &HashSet<&str>) -> (Mutation, Mutation) {
    let held = |k: &str| hit.contains(k) || follows(k).is_some_and(|f| hit.contains(f));
    let part = |want: bool| {
        let pick = |from: &Option<Fields>, touch: bool| from.as_ref().map(|f| f.iter()
            .filter(|(k, _)| if *k == "updated_at" { touch } else { held(k) == want }).map(|(k, v)| (k.clone(), v.clone())).collect());
        Mutation { changes: pick(&m.changes, true), base: pick(&m.base, false), ..m.clone() }
    };
    (part(true), part(false))
}

pub struct Held { pub conflict: ServerConflict, pub mutations: Vec<Mutation>, pub message: Option<String> }
/// 从操作中取出与冲突相关的改动。view 用来查检查项和评论属于哪个任务。
pub fn split(mutations: &[Mutation], result: &OpResult, view: &State) -> (Vec<Held>, Vec<Mutation>) {
    let whole = || {
        let conflict = result.conflicts.first().cloned().or_else(|| mutations.first().map(|m| ServerConflict {
            entity: m.entity, id: m.id.clone(), reason: "field".into(), fields: m.base.iter().flat_map(|b| b.keys().cloned()).collect(), current: None,
        }));
        let message = result.error.as_ref().map(|e| e.message.clone());
        (conflict.map(|conflict| Held { conflict, mutations: mutations.to_vec(), message }).into_iter().collect(), vec![])
    };
    if result.status == "rejected" { return whole() }

    let task_of = |m: &Mutation| m.field("task_id").map(String::from)
        .or_else(|| view.get(m.entity, &m.id)?["task_id"].as_str().map(String::from));
    let mut held = vec![];
    let mut rest = mutations.to_vec();
    // 任务先处理，随附的检查项和评论归到任务名下，不再单列。
    let mut conflicts: Vec<_> = result.conflicts.iter().collect();
    conflicts.sort_by_key(|c| c.entity != Task);
    for c in conflicts {
        let entire = c.reason != "field";
        let hit: HashSet<&str> = c.fields.iter().map(String::as_str).collect();
        // 完成重复任务生成的后继依附于状态。状态未定时后继不能单独出现。
        let next = if c.entity == Task && (entire || hit.contains("status")) { successor(&c.id) } else { None };
        let (mut taken, mut kept) = (vec![], vec![]);
        for m in rest {
            let owner = task_of(&m);
            let own = owner.as_deref() == Some(c.id.as_str());
            if m.entity == c.entity && m.id == c.id {
                if entire || m.action != Action::Update { taken.push(m) }
                else {
                    let (a, b) = cut(&m, &hit);
                    if !a.is_touch() { taken.push(a) }
                    kept.push(b);
                }
            } else if c.entity == Task && ((entire && own) || (own && history_field(&m).is_some_and(|f| hit.contains(f)))
                || (next.is_some() && ((m.entity == Task && Some(&m.id) == next.as_ref()) || owner == next))) {
                taken.push(m)
            } else { kept.push(m) }
        }
        // 检查项等随附改动仍要提交时，才保留对任务更新时间的改动。
        if !kept.iter().any(|m| task_of(m).as_deref() == Some(c.id.as_str())) { kept.retain(|m| !(m.id == c.id && m.is_touch())) }
        rest = kept;
        if !taken.is_empty() { held.push(Held { conflict: c.clone(), mutations: taken, message: None }) }
    }
    // 冲突不在本操作内时无从拆分，整体留存，避免原样重发形成死循环。
    if held.is_empty() { return whole() }
    if rest.iter().all(Mutation::is_touch) { rest.clear() }
    (held, rest)
}
/// 新冲突是否应并入已有的一条：目标只存在于那条冲突里，或是同一处内容的后续改动。
pub fn joins(prior: &StoredConflict, c: &ServerConflict) -> bool {
    let p = &prior.conflict;
    prior.mutations.iter().any(|m| m.action == Action::Create && m.entity == c.entity && m.id == c.id)
        || (p.entity == c.entity && p.id == c.id && p.reason == c.reason && (c.reason != "field" || p.fields.iter().any(|f| c.fields.contains(f))))
}
