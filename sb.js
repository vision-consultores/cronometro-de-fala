/* Cronômetro de Fala · ligação com o Supabase.
   Oferece à ferramenta a mesma interface de documentos que ela usava (doc/collection/onSnapshot),
   gravando na tabela public.docs, e funções para a sala da fila de fala. */
(function(){
  "use strict";
  const CFG = window.CF_CONFIG || {};

  function makeClient(){
    if (!window.supabase || !CFG.url || !CFG.key) return null;
    return window.supabase.createClient(CFG.url, CFG.key, {
      auth: { persistSession: true, autoRefreshToken: true, storageKey: "cf-auth" },
      realtime: { params: { eventsPerSecond: 10 } }
    });
  }

  function errCode(e){
    if (!e) return "unavailable";
    const s = String(e.code || ""), st = e.status || 0, msg = String(e.message || "");
    if (s === "42501" || st === 401 || st === 403 || /JWT|permission|row-level/i.test(msg)) return "not_granted";
    if (s === "22P02" || s === "23502" || st === 400) return "invalid_argument";
    return "unavailable";
  }
  const fail = e => ({ code: errCode(e), message: (e && e.message) || "erro" });

  /* Documentos: path "col/id". Mantém um espelho em memória atualizado em tempo real. */
  function createDb(client){
    const cache = new Map();          // col -> Map(id -> data)
    const loaded = new Set();         // coleções já lidas
    const listeners = new Set();      // {col, id|null, next, error}
    let channel = null;

    const colMap = col => { if (!cache.has(col)) cache.set(col, new Map()); return cache.get(col); };
    const split = path => { const i = path.indexOf("/"); return [path.slice(0, i), path.slice(i + 1)]; };
    const frozen = v => v == null ? undefined : JSON.parse(JSON.stringify(v));
    const docSnap = (id, data) => ({ id, exists: data !== undefined, data: () => frozen(data), metadata: { fromCache: false, hasPendingWrites: false } });

    function emit(col){
      listeners.forEach(l => {
        if (l.col !== col || !loaded.has(col)) return;
        try {
          if (l.id == null){
            const docs = [...colMap(col).entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([id, d]) => docSnap(id, d));
            l.next({ docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false, hasPendingWrites: false }, docChanges: () => [] });
          } else l.next(docSnap(l.id, colMap(col).get(l.id)));
        } catch(e){ console.error(e); }
      });
    }
    async function load(col){
      const { data, error } = await client.from("docs").select("id,data").eq("col", col);
      if (error) throw error;
      const m = new Map(); (data || []).forEach(r => m.set(r.id, r.data));
      cache.set(col, m); loaded.add(col); emit(col);
    }
    function ensureChannel(){
      if (channel) return;
      channel = client.channel("cf-docs")
        .on("postgres_changes", { event: "*", schema: "public", table: "docs" }, p => {
          const row = p.new && p.new.col ? p.new : p.old;
          if (!row || !row.col) return;
          if (p.eventType === "DELETE") colMap(row.col).delete(row.id);
          else colMap(row.col).set(row.id, p.new.data);
          emit(row.col);
        })
        .subscribe(status => { if (status === "SUBSCRIBED") refreshAll(); });
    }
    function refreshAll(){ [...loaded].forEach(col => load(col).catch(() => {})); }
    document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshAll(); });
    setInterval(refreshAll, 60000);

    function subscribe(col, id, next, error){
      const l = { col, id, next, error }; listeners.add(l); ensureChannel();
      if (loaded.has(col)) setTimeout(() => emit(col), 0);
      else load(col).catch(e => { if (error) error(fail(e)); });
      return () => listeners.delete(l);
    }

    return {
      doc(path){
        const [col, id] = split(path);
        return {
          id, path,
          async get(){ if (!loaded.has(col)) await load(col); return docSnap(id, colMap(col).get(id)); },
          async set(data){
            colMap(col).set(id, frozen(data)); emit(col);
            const { error } = await client.from("docs").upsert({ col, id, data, updated_at: new Date().toISOString() });
            if (error) throw fail(error);
          },
          async update(data){ return this.set(Object.assign({}, colMap(col).get(id) || {}, data)); },
          async delete(){
            colMap(col).delete(id); emit(col);
            const { error } = await client.from("docs").delete().eq("col", col).eq("id", id);
            if (error) throw fail(error);
          },
          onSnapshot(next, error){ return subscribe(col, id, next, error); }
        };
      },
      collection(col){
        return { path: col, onSnapshot(next, error){ return subscribe(col, null, next, error); } };
      }
    };
  }

  /* Downloads: arquivo gerado no navegador. */
  const downloads = {
    async save({ filename, data }){
      const blob = data instanceof Blob ? data : new Blob([data], { type: /\.csv$/i.test(filename) ? "text/csv;charset=utf-8" : /\.json$/i.test(filename) ? "application/json" : "application/octet-stream" });
      const url = URL.createObjectURL(blob), a = document.createElement("a");
      a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      return { status: "saved" };
    }
  };

  /* Sala da fila de fala (lado do organizador). */
  function createRoom(client){
    let code = null, chan = null, handsCb = null, handsChan = null, lastState = null;
    function joinChannel(){
      if (chan){ client.removeChannel(chan); chan = null; }
      if (!code) return;
      chan = client.channel("sala-" + code, { config: { broadcast: { self: false } } })
        .on("broadcast", { event: "hand" }, () => { fetchHands(); })
        .on("broadcast", { event: "hello" }, () => { if (lastState) send(lastState); })
        .on("broadcast", { event: "sync" }, () => { if (lastState) send(lastState); })
        .subscribe();
    }
    function send(st){ if (chan) chan.send({ type: "broadcast", event: "state", payload: Object.assign({}, st, { now: Date.now() }) }).catch(() => {}); }
    async function fetchHands(){
      if (!code || !handsCb) return;
      const { data, error } = await client.from("hands").select("client_id,pid,mid,raised,raised_at").eq("room", code);
      if (!error) handsCb((data || []).map(r => ({ id: r.client_id, pid: r.pid, mid: r.mid, raised: r.raised, at: r.raised_at ? Date.parse(r.raised_at) : 0 })));
    }
    return {
      setCode(c){
        if (c === code) return; code = c; joinChannel(); fetchHands();
      },
      onHands(cb){
        handsCb = cb;
        if (!handsChan){
          handsChan = client.channel("cf-hands")
            .on("postgres_changes", { event: "*", schema: "public", table: "hands" }, () => fetchHands())
            .subscribe(s => { if (s === "SUBSCRIBED") fetchHands(); });
          setInterval(fetchHands, 15000);
          document.addEventListener("visibilitychange", () => { if (!document.hidden) fetchHands(); });
        }
        fetchHands();
      },
      async publish(st){
        if (!code) return;
        lastState = Object.assign({ code }, st);
        const { error } = await client.from("rooms").upsert({ code, mid: st.mid, title: st.title || "", participants: st.participants, speaker: st.speaker ? st.speaker.pid : null, queue: st.order, updated_at: new Date().toISOString() });
        if (error) throw fail(error);
        send(lastState);
      },
      async lower(pid){
        if (!code) return;
        const { error } = await client.from("hands").update({ raised: false, raised_at: null, updated_at: new Date().toISOString() }).eq("room", code).eq("pid", pid).eq("raised", true);
        if (error) throw fail(error);
        fetchHands();
      },
      async retire(oldCode){ if (oldCode) await client.from("rooms").delete().eq("code", oldCode); }
    };
  }

  window.CF_SB = { makeClient, createDb, downloads, createRoom, errCode };
})();
