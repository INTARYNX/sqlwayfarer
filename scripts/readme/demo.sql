-- The database the pictures of the README are taken on: a small shop, made up and
-- deterministic (the same pictures every time). Run by demoServer.js, which creates the
-- database first; never by hand on a database that holds something.
--
-- What it is for: Sales.PlaceOrder writes two tables, and the triggers carry its
-- writes to five more.
--
--   PlaceOrder -> Orders     -> Orders_Balance  -> Sales.CustomerBalance
--              -> OrderLines -> OrderLines_Stock -> Stock.Items, Stock.Movements
--                                  Items -> Items_LowStock -> Stock.Reorders, Audit.Changes
CREATE SCHEMA Sales;
GO
CREATE SCHEMA Catalog;
GO
CREATE SCHEMA Stock;
GO
CREATE SCHEMA Billing;
GO
CREATE SCHEMA Audit;
GO
CREATE TABLE Catalog.Categories (
    CategoryID int IDENTITY CONSTRAINT PK_Categories PRIMARY KEY,
    Name nvarchar(50) NOT NULL
);
CREATE TABLE Catalog.Products (
    ProductID int IDENTITY CONSTRAINT PK_Products PRIMARY KEY,
    CategoryID int NOT NULL CONSTRAINT FK_Products_Categories REFERENCES Catalog.Categories(CategoryID),
    Name nvarchar(100) NOT NULL,
    UnitPrice decimal(10,2) NOT NULL CONSTRAINT CK_Products_UnitPrice CHECK (UnitPrice >= 0),
    Discontinued bit NOT NULL CONSTRAINT DF_Products_Discontinued DEFAULT 0
);
CREATE TABLE Sales.Customers (
    CustomerID int IDENTITY CONSTRAINT PK_Customers PRIMARY KEY,
    Name nvarchar(100) NOT NULL,
    City nvarchar(60) NOT NULL,
    Country char(2) NOT NULL,
    CreditLimit decimal(12,2) NOT NULL CONSTRAINT DF_Customers_CreditLimit DEFAULT 5000
);
CREATE TABLE Sales.Orders (
    OrderID int IDENTITY CONSTRAINT PK_Orders PRIMARY KEY,
    CustomerID int NOT NULL CONSTRAINT FK_Orders_Customers REFERENCES Sales.Customers(CustomerID),
    OrderDate date NOT NULL CONSTRAINT DF_Orders_OrderDate DEFAULT SYSDATETIME(),
    Status varchar(12) NOT NULL CONSTRAINT DF_Orders_Status DEFAULT 'open',
    Total decimal(12,2) NOT NULL CONSTRAINT DF_Orders_Total DEFAULT 0
);
CREATE TABLE Sales.OrderLines (
    OrderLineID int IDENTITY CONSTRAINT PK_OrderLines PRIMARY KEY,
    OrderID int NOT NULL CONSTRAINT FK_OrderLines_Orders REFERENCES Sales.Orders(OrderID),
    ProductID int NOT NULL CONSTRAINT FK_OrderLines_Products REFERENCES Catalog.Products(ProductID),
    Quantity int NOT NULL CONSTRAINT CK_OrderLines_Quantity CHECK (Quantity > 0),
    UnitPrice decimal(10,2) NOT NULL
);
CREATE TABLE Sales.CustomerBalance (
    CustomerID int CONSTRAINT PK_CustomerBalance PRIMARY KEY CONSTRAINT FK_CustomerBalance_Customers REFERENCES Sales.Customers(CustomerID),
    Balance decimal(12,2) NOT NULL
);
CREATE TABLE Stock.Items (
    ProductID int CONSTRAINT PK_Items PRIMARY KEY CONSTRAINT FK_Items_Products REFERENCES Catalog.Products(ProductID),
    OnHand int NOT NULL,
    ReorderLevel int NOT NULL
);
CREATE TABLE Stock.Movements (
    MovementID int IDENTITY CONSTRAINT PK_Movements PRIMARY KEY,
    ProductID int NOT NULL CONSTRAINT FK_Movements_Products REFERENCES Catalog.Products(ProductID),
    OrderLineID int NULL CONSTRAINT FK_Movements_OrderLines REFERENCES Sales.OrderLines(OrderLineID),
    Delta int NOT NULL
);
CREATE TABLE Stock.Reorders (
    ReorderID int IDENTITY CONSTRAINT PK_Reorders PRIMARY KEY,
    ProductID int NOT NULL CONSTRAINT FK_Reorders_Products REFERENCES Catalog.Products(ProductID),
    Quantity int NOT NULL
);
CREATE TABLE Billing.Invoices (
    InvoiceID int IDENTITY CONSTRAINT PK_Invoices PRIMARY KEY,
    OrderID int NOT NULL CONSTRAINT FK_Invoices_Orders REFERENCES Sales.Orders(OrderID),
    IssuedOn date NOT NULL,
    Amount decimal(12,2) NOT NULL
);
CREATE TABLE Billing.Payments (
    PaymentID int IDENTITY CONSTRAINT PK_Payments PRIMARY KEY,
    InvoiceID int NOT NULL CONSTRAINT FK_Payments_Invoices REFERENCES Billing.Invoices(InvoiceID),
    PaidOn date NOT NULL,
    Amount decimal(12,2) NOT NULL
);
CREATE TABLE Audit.Changes (
    ChangeID int IDENTITY CONSTRAINT PK_Changes PRIMARY KEY,
    TableName sysname NOT NULL,
    KeyValue int NOT NULL,
    OldValue int NULL,
    NewValue int NULL
);
CREATE INDEX IX_Orders_CustomerID ON Sales.Orders(CustomerID) INCLUDE (OrderDate, Total);
CREATE INDEX IX_OrderLines_OrderID ON Sales.OrderLines(OrderID) INCLUDE (ProductID, Quantity, UnitPrice);
GO
-- The rows, before the triggers: numbers taken from the row number, never at random.
INSERT INTO Catalog.Categories (Name) VALUES (N'Coffee'), (N'Tea'), (N'Equipment'), (N'Accessories');
INSERT INTO Catalog.Products (CategoryID, Name, UnitPrice) VALUES
    (1, N'Ethiopia Yirgacheffe 250 g', 12.50), (1, N'Colombia Huila 250 g', 11.00), (1, N'House espresso 1 kg', 29.90),
    (2, N'Sencha 100 g', 9.80), (2, N'Earl Grey 100 g', 7.40), (3, N'Gooseneck kettle', 64.00),
    (3, N'Burr grinder', 149.00), (3, N'French press', 34.50), (4, N'Paper filters x100', 5.20), (4, N'Digital scale', 27.00);
INSERT INTO Sales.Customers (Name, City, Country) VALUES
    (N'Harbour Café', N'Bristol', 'GB'), (N'Le Petit Zinc', N'Lyon', 'FR'), (N'Kaffeehaus Linden', N'Berlin', 'DE'),
    (N'Bean & Leaf', N'Dublin', 'IE'), (N'Caffè Aurora', N'Torino', 'IT'), (N'Northside Roasters', N'Portland', 'US'),
    (N'Café del Puerto', N'Valencia', 'ES'), (N'Maison Verte', N'Bruxelles', 'BE'), (N'Fjord Kaffe', N'Bergen', 'NO'),
    (N'Tasse & Co', N'Genève', 'CH'), (N'Corner Brew', N'Toronto', 'CA'), (N'Sakura Tea Room', N'Kyoto', 'JP');
INSERT INTO Stock.Items (ProductID, OnHand, ReorderLevel) SELECT ProductID, 200 + ProductID * 37, 50 FROM Catalog.Products;
WITH n AS (SELECT TOP (4000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i FROM sys.all_columns a CROSS JOIN sys.all_columns b)
INSERT INTO Sales.Orders (CustomerID, OrderDate, Status)
SELECT 1 + (i * i * 3 + i * 5) % 31 % 12, DATEADD(day, i / 11, '20260101'), CASE WHEN i % 17 = 0 THEN 'cancelled' WHEN i > 3900 THEN 'open' ELSE 'shipped' END
FROM n ORDER BY i;
INSERT INTO Sales.OrderLines (OrderID, ProductID, Quantity, UnitPrice)
SELECT o.OrderID, p.ProductID, 1 + (o.OrderID * 3 + p.ProductID) % 6, p.UnitPrice
FROM Sales.Orders o JOIN Catalog.Products p ON (o.OrderID * 5 + p.ProductID * 3) % 7 < 2;
UPDATE o SET Total = l.Total
FROM Sales.Orders o JOIN (SELECT OrderID, SUM(Quantity * UnitPrice) AS Total FROM Sales.OrderLines GROUP BY OrderID) l ON l.OrderID = o.OrderID;
INSERT INTO Billing.Invoices (OrderID, IssuedOn, Amount) SELECT OrderID, DATEADD(day, 2, OrderDate), Total FROM Sales.Orders WHERE Status = 'shipped';
INSERT INTO Billing.Payments (InvoiceID, PaidOn, Amount) SELECT InvoiceID, DATEADD(day, 20, IssuedOn), Amount FROM Billing.Invoices WHERE InvoiceID % 9 <> 0;
INSERT INTO Sales.CustomerBalance (CustomerID, Balance)
SELECT o.CustomerID, SUM(o.Total) FROM Sales.Orders o WHERE o.Status = 'open' GROUP BY o.CustomerID;
GO
CREATE TRIGGER Sales.Orders_Balance ON Sales.Orders AFTER INSERT AS
BEGIN
    SET NOCOUNT ON;
    MERGE Sales.CustomerBalance AS target
    USING (SELECT CustomerID, SUM(Total) AS Total FROM inserted GROUP BY CustomerID) AS source
        ON target.CustomerID = source.CustomerID
    WHEN MATCHED THEN UPDATE SET Balance = target.Balance + source.Total
    WHEN NOT MATCHED THEN INSERT (CustomerID, Balance) VALUES (source.CustomerID, source.Total);
END
GO
CREATE TRIGGER Sales.OrderLines_Stock ON Sales.OrderLines AFTER INSERT AS
BEGIN
    SET NOCOUNT ON;
    UPDATE s SET OnHand = s.OnHand - i.Quantity
    FROM Stock.Items s
    JOIN (SELECT ProductID, SUM(Quantity) AS Quantity FROM inserted GROUP BY ProductID) i ON i.ProductID = s.ProductID;

    INSERT INTO Stock.Movements (ProductID, OrderLineID, Delta)
    SELECT ProductID, OrderLineID, -Quantity FROM inserted;
END
GO
CREATE TRIGGER Stock.Items_LowStock ON Stock.Items AFTER UPDATE AS
BEGIN
    SET NOCOUNT ON;
    INSERT INTO Stock.Reorders (ProductID, Quantity)
    SELECT i.ProductID, i.ReorderLevel * 4 FROM inserted i WHERE i.OnHand < i.ReorderLevel;

    INSERT INTO Audit.Changes (TableName, KeyValue, OldValue, NewValue)
    SELECT N'Stock.Items', i.ProductID, d.OnHand, i.OnHand
    FROM inserted i JOIN deleted d ON d.ProductID = i.ProductID;
END
GO
CREATE FUNCTION Sales.OrderTotal (@OrderID int) RETURNS decimal(12,2) AS
BEGIN
    RETURN (SELECT SUM(Quantity * UnitPrice) FROM Sales.OrderLines WHERE OrderID = @OrderID);
END
GO
CREATE PROCEDURE Sales.PlaceOrder @CustomerID int, @ProductID int, @Quantity int AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @OrderID int, @Price decimal(10,2);

    SELECT @Price = UnitPrice FROM Catalog.Products WHERE ProductID = @ProductID;

    INSERT INTO Sales.Orders (CustomerID, Total) VALUES (@CustomerID, @Price * @Quantity);
    SET @OrderID = SCOPE_IDENTITY();

    INSERT INTO Sales.OrderLines (OrderID, ProductID, Quantity, UnitPrice)
    VALUES (@OrderID, @ProductID, @Quantity, @Price);
END
GO
CREATE PROCEDURE Sales.CancelOrder @OrderID int AS
BEGIN
    SET NOCOUNT ON;
    UPDATE Sales.Orders SET Status = 'cancelled' WHERE OrderID = @OrderID;
    UPDATE b SET Balance = b.Balance - o.Total
    FROM Sales.CustomerBalance b JOIN Sales.Orders o ON o.CustomerID = b.CustomerID WHERE o.OrderID = @OrderID;
END
GO
CREATE PROCEDURE Billing.IssueInvoice @OrderID int AS
BEGIN
    SET NOCOUNT ON;
    INSERT INTO Billing.Invoices (OrderID, IssuedOn, Amount) VALUES (@OrderID, SYSDATETIME(), Sales.OrderTotal(@OrderID));
    UPDATE Sales.Orders SET Status = 'shipped' WHERE OrderID = @OrderID;
END
GO
CREATE PROCEDURE Catalog.ChangePrice @ProductID int, @UnitPrice decimal(10,2) AS
BEGIN
    SET NOCOUNT ON;
    UPDATE Catalog.Products SET UnitPrice = @UnitPrice WHERE ProductID = @ProductID;
END
GO
CREATE VIEW Sales.CustomerRevenue AS
SELECT c.CustomerID, c.Name, c.Country, COUNT(DISTINCT o.OrderID) AS Orders, SUM(l.Quantity * l.UnitPrice) AS Revenue
FROM Sales.Customers c
JOIN Sales.Orders o ON o.CustomerID = c.CustomerID
JOIN Sales.OrderLines l ON l.OrderID = o.OrderID
WHERE o.Status <> 'cancelled'
GROUP BY c.CustomerID, c.Name, c.Country;
GO
CREATE VIEW Billing.UnpaidInvoices AS
SELECT i.InvoiceID, i.OrderID, i.IssuedOn, i.Amount
FROM Billing.Invoices i LEFT JOIN Billing.Payments p ON p.InvoiceID = i.InvoiceID
WHERE p.PaymentID IS NULL;
GO
CREATE VIEW Catalog.ProductSales AS
SELECT p.ProductID, p.Name, k.Name AS Category, p.UnitPrice AS CurrentPrice, SUM(l.Quantity) AS Sold
FROM Catalog.Products p
JOIN Catalog.Categories k ON k.CategoryID = p.CategoryID
JOIN Sales.OrderLines l ON l.ProductID = p.ProductID
GROUP BY p.ProductID, p.Name, k.Name, p.UnitPrice;
GO
EXEC sys.sp_addextendedproperty N'MS_Description', N'One row per order. The total is kept in step with the lines by the procedures.', N'SCHEMA', N'Sales', N'TABLE', N'Orders';
EXEC sys.sp_addextendedproperty N'MS_Description', N'open, shipped or cancelled.', N'SCHEMA', N'Sales', N'TABLE', N'Orders', N'COLUMN', N'Status';
GO
