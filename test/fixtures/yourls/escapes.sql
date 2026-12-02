# A dump made by hand for the reader tests: every MySQL escape, doubled quotes, comments,
# hex and bit values, introducers, and both insert forms. No real data.
/*!40101 SET NAMES utf8mb4 */;
/*M!999999\- enable the sandbox mode */
-- a comment line with 'quotes', a "double quote", and a ; semicolon
CREATE TABLE `notes` (
  `id` int NOT NULL,
  `body` text COMMENT 'it''s the body; with a ) in it',
  `ip` varchar(41) NOT NULL DEFAULT '',
  `extra` blob,
  PRIMARY KEY (`id`),
  KEY `ip` (`ip`)
) ENGINE=InnoDB;
CREATE TABLE `other` (`id` int, `secret` varchar(41));
INSERT INTO `other` VALUES (1,'198.51.100.200'),(2,'2001:db8::200');
/* A block comment
   over two lines; with a ; and a 'quote' */
INSERT INTO `notes` VALUES (1,'plain','192.0.2.1',NULL),(2,'a);b','192.0.2.2',NULL),(3,'it\'s','192.0.2.3','x'),(4,'it''s','192.0.2.4',NULL);
INSERT INTO `notes` (`id`, `body`, `ip`, `extra`) VALUES (5,'\0\b\n\r\t\Z\\\%\_\x\'\"','2001:db8::5',0x41);
INSERT INTO notes (id, ip, body) VALUES (6, '2001:db8::6', "double ""quoted"" \"text\"");
INSERT IGNORE INTO `notes` VALUES (7,X'48656C6C6F','192.0.2.7',_binary 'bin'),(8,0x576F726C64,'192.0.2.8',_utf8mb4'intro');
REPLACE INTO `yourdb`.`notes` VALUES (9, 'qualified', '192.0.2.9', b'101');
INSERT INTO `notes` VALUES (10,'emoji 😀 and ü','192.0.2.10',NULL) /* trailing comment */ ;
INSERT INTO `notes` VALUES (11,'line
break','192.0.2.11',NULL);
INSERT INTO `notes` VALUES ( 12 , -3.5e2 , '192.0.2.12' , TRUE ) ;
INSERT INTO `notes` VALUES (13,'ends with a backslash \\','192.0.2.13',NULL),(14,'',  '192.0.2.14',  '');
/*!40000 INSERT INTO `notes` VALUES (15,'inside an executable comment','192.0.2.15',NULL) */;
INSERT INTO `notes` VALUES (16,'a -- not a comment # nor this /* nor this */','192.0.2.16',NULL);
