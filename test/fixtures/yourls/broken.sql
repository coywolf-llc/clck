-- A broken dump made by hand. Every statement after a broken one is still read.
CREATE TABLE `notes` (`id` int, `body` text, `ip` varchar(41));
INSERT INTO `notes` VALUES (1,'ok','192.0.2.1');
INSERT INTO `notes` VALUES (2,'missing comma' '192.0.2.2');
INSERT INTO `notes` VALUES (3,'too','many','values','192.0.2.3');
INSERT INTO `notes` VALUES (4 'x','192.0.2.4');
INSERT INTO `notes` VALUES (5,garbage!,'192.0.2.5');
INSERT INTO `notes` VALUES (6,'ok again','192.0.2.6');
INSERT INTO `nocreate` VALUES (7,'no column order','192.0.2.7');
INSERT INTO `notes` SELECT * FROM `elsewhere`;
SELECT 'a;b' FROM dual;
INSERT INTO `notes` VALUES (8,X'zz','192.0.2.8');
INSERT INTO `notes` VALUES (9,'last','192.0.2.9'),(10,'cut off
