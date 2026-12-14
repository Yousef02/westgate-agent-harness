-- Fake catalog and vendor price lists for the prototype.
INSERT INTO catalog (part_number, description) VALUES
  ('BRG-6204', 'Deep groove ball bearing 6204-2RS, 20x47x14 mm, sealed'),
  ('BRG-6305', 'Deep groove ball bearing 6305-ZZ, 25x62x17 mm, shielded'),
  ('MTR-NEMA23', 'NEMA 23 stepper motor, 1.9 Nm, 2.8 A'),
  ('MTR-NEMA17', 'NEMA 17 stepper motor, 0.45 Nm, 1.7 A'),
  ('BLT-GT2-6', 'GT2 timing belt, 6 mm wide, per metre'),
  ('PLY-GT2-20', 'GT2 timing pulley, 20 tooth, 5 mm bore'),
  ('RAIL-MGN12-400', 'MGN12 linear rail, 400 mm, with carriage'),
  ('SCR-M5X16', 'M5x16 socket head cap screw, stainless, box of 100'),
  ('SNS-IND-M12', 'Inductive proximity sensor, M12, NPN, 4 mm range'),
  ('CPL-5X8', 'Flexible shaft coupling, 5 mm to 8 mm');

INSERT INTO vendor_prices (part_number, vendor, unit_cost, lead_days) VALUES
  ('BRG-6204', 'northfield', 3.10, 3),
  ('BRG-6204', 'apex', 3.45, 2),
  ('BRG-6305', 'northfield', 5.80, 3),
  ('MTR-NEMA23', 'apex', 28.50, 7),
  ('MTR-NEMA23', 'kestrel', 31.00, 4),
  ('MTR-NEMA17', 'apex', 11.20, 7),
  ('BLT-GT2-6', 'kestrel', 1.90, 5),
  ('PLY-GT2-20', 'kestrel', 2.40, 5),
  ('RAIL-MGN12-400', 'northfield', 24.00, 10),
  ('SCR-M5X16', 'northfield', 6.50, 2),
  ('SNS-IND-M12', 'apex', 9.75, 6),
  ('CPL-5X8', 'kestrel', 4.10, 5);
