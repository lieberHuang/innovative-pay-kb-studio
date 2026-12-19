const workbenchHistory = (() => {
  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("innovative-pay-workbench-history", 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("records", { keyPath: "id", autoIncrement: true });
        db.createObjectStore("snapshots");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function transact(stores, mode, run) {
    const db = await openDatabase();
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction(stores, mode);
        transaction.onabort = () => reject(transaction.error || new Error("历史记录事务已取消"));
        try {
          const request = run(transaction);
          transaction.oncomplete = () => resolve(request?.result);
        } catch (err) {
          transaction.abort();
          reject(err);
        }
      });
    } finally {
      db.close();
    }
  }

  return {
    add(record, snapshot) {
      return transact(["records", "snapshots"], "readwrite", (transaction) => {
        const request = transaction.objectStore("records").add(record);
        request.onsuccess = () => transaction.objectStore("snapshots").add(snapshot, request.result);
        return request;
      });
    },
    list() {
      return transact(["records"], "readonly", (transaction) => transaction.objectStore("records").getAll());
    },
    get(id) {
      return transact(["snapshots"], "readonly", (transaction) => transaction.objectStore("snapshots").get(id));
    },
    remove(id) {
      return transact(["records", "snapshots"], "readwrite", (transaction) => {
        transaction.objectStore("snapshots").delete(id);
        return transaction.objectStore("records").delete(id);
      });
    },
  };
})();
