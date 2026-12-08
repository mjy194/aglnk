-- Leave the original table accessible to Workers that only know the initial delivery.
CREATE TABLE wake_deliveries (
  subscription TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  request TEXT NOT NULL REFERENCES requests(id),
  attempts INTEGER NOT NULL DEFAULT 0,
  next INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','sent','dead')),
  generation INTEGER NOT NULL CHECK (generation>0),
  sent_at INTEGER,
  PRIMARY KEY(subscription, request, generation)
);

INSERT INTO wake_deliveries(subscription,request,attempts,next,state,generation,sent_at)
SELECT subscription,request,attempts,next,state,generation,sent_at FROM deliveries WHERE generation>0;
DELETE FROM deliveries WHERE generation>0;

CREATE INDEX wake_deliveries_ready ON wake_deliveries(state, next);
CREATE INDEX wake_deliveries_request_generation ON wake_deliveries(request, generation);

CREATE VIEW request_deliveries AS
SELECT subscription,request,attempts,next,state,generation,sent_at FROM deliveries WHERE generation=0
UNION ALL
SELECT subscription,request,attempts,next,state,generation,sent_at FROM wake_deliveries;
